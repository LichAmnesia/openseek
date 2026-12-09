import { describe, expect, test } from "bun:test";
import { buildReport } from "../src/fleet/report.ts";
import { runEnv } from "../src/agent/store.ts";
import { type PipelineDef, render, validatePipeline } from "../src/fleet/pipeline.ts";
import type { SnapshotCreate, SnapshotOps } from "../src/fleet/snapshot.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const STAGES = ["SPEC", "ENGINE", "INTEGRATE", "QA"];

function snapped(over: Partial<PipelineDef> = {}, jobs = ["a", "b", "c", "d"], batchOver: Record<string, unknown> = {}) {
  return pipeline({
    seats: 3,
    stages: [
      { id: "SPEC", prompt: "spec {{job.id}}", writes: "reports" },
      { id: "ENGINE", prompt: "engine {{job.id}}" },
      { id: "INTEGRATE", prompt: "integrate {{batch.jobs}}", batch: { min: 2, max: 3, maxWaitMin: 20, snapshot: true, snapshotLinks: ["hosting/node_modules"], ...batchOver }, gate: "build", fingerprint: "fp" },
      { id: "QA", prompt: "qa {{job.id}} on {{batch.fingerprint}} at {{batch.snapshot}}", role: "qa", repair: "ENGINE", gate: "qa-gate" },
    ],
    jobs: jobs.map((id) => ({ id })),
    ...over,
  });
}

function fakeSnapshots() {
  const created: SnapshotCreate[] = [];
  const removed: string[] = [];
  const ops: SnapshotOps = {
    async create(input) {
      created.push(input);
      return { root: input.dir, cwd: input.dir, commit: `commit-${created.length}` };
    },
    async remove(_cwd, root) {
      removed.push(root);
    },
  };
  return { ops, created, removed };
}

const st = (h: Harness, id: string) => {
  const j = h.ledger.job("t", id);
  return `${j?.status}@${j ? STAGES[j.stage_index] : "?"}`;
};
const ok = (output = "ok") => ({ ok: true, code: 0, output, timedOut: false });
const finishBatch = (h: Harness, id: number) => {
  h.agents.updateRun(h.ledger.batch(id)?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "integrated" }) });
};

/** Walk the named jobs from wherever they are to ready-at-INTEGRATE. */
async function toReady(h: Harness, ids: string[]) {
  for (const id of ids) if (st(h, id) === "running@SPEC") h.finish(id, {});
  await h.tick();
  for (const id of ids) if (st(h, id) === "running@ENGINE") h.finish(id, {});
  await h.tick();
}

/** Open and build batch 1 with a, b; returns once they run QA. */
async function builtBatch(h: Harness, fingerprint = "BUILD-1") {
  await h.tick();
  await toReady(h, ["a", "b"]);
  const b = h.ledger.batches("t").at(-1);
  expect(b?.status).toBe("building");
  h.gateResults.push(ok("built"), ok(`${fingerprint}\n`));
  finishBatch(h, b?.id ?? 0);
  await h.tick();
  return b?.id ?? 0;
}

describe("snapshot builds", () => {
  test("gate and fingerprint run in the snapshot; the freeze lifts at build, before QA ends", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({ seats: 5 }), undefined, undefined, { snapshot: snaps.ops });
    const id = await builtBatch(h);

    expect(snaps.created).toHaveLength(1);
    expect(snaps.created[0]?.dir).toBe(`/.fleet-snapshots/t/batch-${id}`); // <cwd>/../.fleet-snapshots/<pipeline>, with cwd /tmp
    expect(snaps.created[0]?.links).toEqual(["hosting/node_modules"]);
    const [gate, fp] = h.gateCalls;
    expect(gate?.cmd).toBe("build");
    expect(gate?.cwd).toBe(snaps.created[0]?.dir ?? "");
    expect(gate?.env.FLEET_SNAPSHOT_DIR).toBe(snaps.created[0]?.dir ?? "");
    expect(fp?.cwd).toBe(snaps.created[0]?.dir ?? "");
    expect(fp?.env.FLEET_SNAPSHOT_DIR).toBe(snaps.created[0]?.dir ?? "");

    const row = h.ledger.batch(id);
    expect(row?.status).toBe("qa");
    expect(row?.fingerprint).toBe("BUILD-1");
    expect(row?.snapshot_commit).toBe("commit-1");
    expect(st(h, "a")).toBe("running@QA");
    // Frozen no more, with both QAs still running.
    expect(h.ledger.activeBatch("t")).toBeNull();
    h.finish("c", {});
    await h.tick();
    expect(st(h, "c")).toBe("running@ENGINE"); // a build-inputs stage runs during QA: the F-1 acceptance
    expect(st(h, "a")).toBe("running@QA");
  });

  test("parked jobs resume as soon as the build passes", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({ seats: 4 }), undefined, undefined, { snapshot: snaps.ops });
    await h.tick(); // a b c d on SPEC
    h.finish("a", {});
    h.finish("b", {});
    h.finish("c", {});
    await h.tick(); // a b c ENGINE
    h.finish("a", {});
    h.finish("b", {});
    h.finish("c", {});
    h.finish("d", {});
    await h.tick(); // a b c batched; d parked at ENGINE
    expect(st(h, "d")).toBe("parked@ENGINE");
    h.gateResults.push(ok("built"), ok("B1"));
    finishBatch(h, h.ledger.activeBatch("t")?.id ?? 0);
    await h.tick();
    expect(st(h, "a")).toBe("running@QA");
    expect(st(h, "d")).toBe("running@ENGINE");
    const kinds = h.ledger.events("t", "d", 20).map((e) => e.kind);
    expect(kinds).toContain("unpark");
  });

  test("QA runs against the snapshot: template, env, roots, fingerprint re-check; its reports gate stays in the job cwd", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped(), undefined, undefined, { snapshot: snaps.ops });
    const id = await builtBatch(h);
    const dir = snaps.created[0]?.dir ?? "";
    const qa = h.launched.find((l) => l.name === "t:a:QA");
    expect(qa?.prompt).toContain(`qa a on BUILD-1 at ${dir}`);
    const run = h.agents.getRun(qa?.id ?? "");
    expect(runEnv(run as never).FLEET_SNAPSHOT_DIR).toBe(dir);
    expect(runEnv(run as never).FLEET_BATCH).toBe(String(id));
    expect(run?.cwd).toBe("/tmp"); // reports must land in the main tree: the snapshot is thrown away
    expect(JSON.parse(run?.read_roots_json ?? "[]")).toContain(dir);
    expect(JSON.parse(run?.write_roots_json ?? "[]")).toContain(dir);

    h.gateCalls.length = 0;
    h.gateResults.push(ok("qa-ok"), ok("BUILD-1"));
    h.finish("a", {});
    await h.tick();
    expect(st(h, "a")).toBe("done@QA");
    const [gate, fp] = h.gateCalls;
    expect(gate?.cmd).toBe("qa-gate");
    expect(gate?.cwd).toBe("/tmp");
    expect(gate?.env.FLEET_SNAPSHOT_DIR).toBe(dir);
    expect(fp?.cmd).toBe("fp");
    expect(fp?.cwd).toBe(dir);
  });

  test("an impl-role reports stage after the build starts fresh: a carried run could not see the snapshot", async () => {
    const snaps = fakeSnapshots();
    const h = harness(
      pipeline({
        seats: 3,
        stages: [
          { id: "ENGINE", prompt: "engine {{job.id}}" },
          { id: "INTEGRATE", prompt: "integrate", batch: { min: 1, max: 1, snapshot: true } },
          { id: "NOTES", prompt: "notes {{job.id}} at {{batch.snapshot}}", writes: "reports" },
        ],
        jobs: [{ id: "a" }],
      }),
      undefined,
      undefined,
      { snapshot: snaps.ops },
    );
    await h.tick();
    h.finish("a", {});
    await h.tick();
    finishBatch(h, h.ledger.activeBatch("t")?.id ?? 0);
    await h.tick();
    const run = h.agents.getRun(h.run("a"));
    expect(h.continued).toEqual([]);
    expect(run?.name).toBe("t:a:NOTES");
    expect(runEnv(run as never).FLEET_SNAPSHOT_DIR).toBe(snaps.created[0]?.dir ?? "");
  });

  test("a changed fingerprint in the snapshot still holds the job", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped(), undefined, undefined, { snapshot: snaps.ops });
    await builtBatch(h);
    h.gateResults.push(ok("qa-ok"), ok("TAMPERED"));
    h.finish("a", {});
    await h.tick();
    expect(st(h, "a")).toBe("held@QA");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("fingerprint changed");
  });

  test("a second batch opens during the first's QA, with its own snapshot and build", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b", "c", "d", "e"]), undefined, undefined, { snapshot: snaps.ops });
    const first = await builtBatch(h, "BUILD-1");
    // a b in QA on batch 1; c d e finish upstream into batch 2.
    await toReady(h, ["c"]);
    h.finish("c", {});
    await h.tick();
    await toReady(h, ["c", "d"]);
    h.finish("d", {});
    await h.tick();
    h.finish("d", {});
    await h.tick();
    const second = h.ledger.activeBatch("t");
    expect(second?.id).not.toBe(first);
    expect(h.ledger.batch(first)?.status).toBe("qa"); // batch 1 still in QA
    h.gateResults.push(ok("built"), ok("BUILD-2"));
    finishBatch(h, second?.id ?? 0);
    await h.tick();
    expect(h.ledger.batch(second?.id ?? 0)?.fingerprint).toBe("BUILD-2");
    expect(snaps.created.map((c) => c.dir)).toEqual([`/.fleet-snapshots/t/batch-${first}`, `/.fleet-snapshots/t/batch-${second?.id}`]);
    expect(h.ledger.snapshotQaBatches("t").map((b) => b.id)).toEqual([first, second?.id ?? 0]);
    // Each QA checks its own build in its own snapshot.
    h.gateCalls.length = 0;
    h.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("a", {});
    await h.tick();
    expect(st(h, "a")).toBe("done@QA");
    expect(h.gateCalls.find((c) => c.cmd === "fp")?.cwd).toBe(`/.fleet-snapshots/t/batch-${first}`);
    h.gateCalls.length = 0;
    const secondJob = JSON.parse(h.ledger.batch(second?.id ?? 0)?.job_ids_json ?? "[]")[0] as string;
    h.gateResults.push(ok(), ok("BUILD-2"));
    h.finish(secondJob, {});
    await h.tick();
    expect(st(h, secondJob)).toBe("done@QA");
    expect(h.gateCalls.find((c) => c.cmd === "fp")?.cwd).toBe(`/.fleet-snapshots/t/batch-${second?.id}`);
  });

  test("QA repair works: back to the impl stage at once, into a later batch, re-QA on the new snapshot", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b", "c"]), undefined, undefined, { snapshot: snaps.ops });
    const first = await builtBatch(h);
    h.finish("a", { status: "failed", summary: "broken", details: "fix it" });
    await h.tick();
    // No freeze, so the repair runs immediately on the impl thread instead of parking.
    expect(st(h, "a")).toBe("running@ENGINE");
    expect(h.continued.at(-1)?.text).toContain("Independent QA");
    expect(h.ledger.job("t", "a")?.batch_id).toBeNull();
    // c arrives; a c form batch 2 while b is still in QA on batch 1.
    h.finish("c", {});
    await h.tick();
    h.finish("c", {});
    h.finish("a", {});
    await h.tick();
    const second = h.ledger.activeBatch("t");
    expect(second?.id).not.toBe(first);
    expect(JSON.parse(second?.job_ids_json ?? "[]").sort()).toEqual(["a", "c"]);
    h.gateResults.push(ok("built"), ok("BUILD-2"));
    finishBatch(h, second?.id ?? 0);
    await h.tick();
    expect(st(h, "a")).toBe("running@QA");
    const reQa = h.launched.filter((l) => l.name === "t:a:QA").at(-1);
    expect(reQa?.prompt).toContain(`on BUILD-2 at /.fleet-snapshots/t/batch-${second?.id}`);
    expect(h.ledger.batch(first)?.status).toBe("qa"); // b still there
  });

  test("closing removes the worktree; a batch with a held job keeps it and says so", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b", "c", "d", "e"]), undefined, undefined, { snapshot: snaps.ops });
    const first = await builtBatch(h);
    h.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("a", {});
    await h.tick();
    h.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("b", {});
    await h.tick();
    await h.sched.drain();
    expect(h.ledger.batch(first)?.status).toBe("closed");
    const dir = h.ledger.batch(first)?.snapshot_root ?? "";
    expect(snaps.removed).toEqual([dir]);
    expect(h.ledger.events("t", undefined, 200).map((e) => e.kind)).toContain("snapshot-removed");
    // Batch 2: one QA is blocked → held → the batch closes keeping its worktree.
    h.finish("c", {});
    await h.tick();
    h.finish("c", {});
    h.finish("d", {});
    await h.tick();
    h.finish("d", {});
    await h.tick();
    const second = h.ledger.activeBatch("t");
    h.gateResults.push(ok("built"), ok("BUILD-2"));
    finishBatch(h, second?.id ?? 0);
    await h.tick();
    const ids = JSON.parse(second?.job_ids_json ?? "[]") as string[];
    for (const j of ids) h.finish(j, { status: "blocked", summary: "env" });
    await h.tick();
    expect(h.ledger.batch(second?.id ?? 0)?.status).toBe("closed");
    expect(snaps.removed).toEqual([dir]); // unchanged
    const kept = h.ledger.events("t", undefined, 200).find((e) => e.kind === "snapshot-kept");
    expect(JSON.parse(kept?.data_json ?? "{}").batch).toBe(second?.id);
  });

  test("a failed batch keeps its snapshot with an event, and every gate retry gets a fresh snapshot", async () => {
    const snaps = fakeSnapshots();
    const p = snapped({}, ["a", "b"]);
    (p.def.stages[2] as { retries?: number }).retries = 1;
    const h = harness(p, undefined, undefined, { snapshot: snaps.ops });
    await h.tick();
    await toReady(h, ["a", "b"]);
    const id = h.ledger.activeBatch("t")?.id ?? 0;
    h.gateResults.push({ ok: false, code: 1, output: "type error", timedOut: false });
    finishBatch(h, id);
    await h.tick();
    expect(h.ledger.batch(id)?.status).toBe("building"); // integrator continues...
    expect(h.continued.at(-1)?.text).toContain("fix the files in your own cwd"); // ...told where to fix
    expect(h.ledger.activeBatch("t")?.id).toBe(id); // still frozen: the gate has not passed
    h.gateResults.push({ ok: false, code: 1, output: "still broken", timedOut: false });
    finishBatch(h, id);
    await h.tick();
    expect(snaps.created).toHaveLength(2);
    expect(h.ledger.batch(id)?.status).toBe("failed");
    expect(snaps.removed).toEqual([]);
    expect(h.ledger.events("t", undefined, 200).map((e) => e.kind)).toContain("snapshot-kept");
  });

  test("a snapshot that cannot be created fails the batch instead of building in place", async () => {
    const h = harness(snapped({}, ["a", "b"]), undefined, undefined, {
      snapshot: {
        create: async () => {
          throw new Error("snapshotLinks: hosting/node_modules does not exist");
        },
        remove: async () => {},
      },
    });
    await h.tick();
    await toReady(h, ["a", "b"]);
    finishBatch(h, h.ledger.activeBatch("t")?.id ?? 0);
    await h.tick();
    expect(h.gateCalls).toEqual([]);
    expect(st(h, "a")).toBe("held@INTEGRATE");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("hosting/node_modules");
  });

  test("teardown runs in the snapshot before removal; its failure is only logged", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b"], { snapshotTeardown: "kill-preview" }), undefined, undefined, { snapshot: snaps.ops });
    const id = await builtBatch(h);
    const dir = h.ledger.batch(id)?.snapshot_dir ?? "";
    h.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("a", {});
    await h.tick();
    h.gateCalls.length = 0;
    h.gateResults.push(ok(), ok("BUILD-1"), { ok: false, code: 1, output: "no pid", timedOut: false });
    h.finish("b", {});
    await h.tick();
    const t = h.gateCalls.find((c) => c.cmd === "kill-preview");
    expect(t?.cwd).toBe(dir);
    expect(t?.env.FLEET_BATCH).toBe(String(id));
    await h.sched.drain();
    expect(snaps.removed).toEqual([dir]);
    expect(h.ledger.events("t", undefined, 200).map((e) => e.kind)).toContain("snapshot-teardown-failed");
  });

  test("a restarted daemon carries on: QA batch stays unfrozen and closes", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b", "c"]), undefined, undefined, { snapshot: snaps.ops });
    const id = await builtBatch(h);
    const h2 = harness(snapped({}, ["a", "b", "c"]), h.ledger, h.agents, { snapshot: snaps.ops });
    h2.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("a", {});
    await h2.tick();
    h2.gateResults.push(ok(), ok("BUILD-1"));
    h.finish("b", {});
    await h2.tick();
    await h2.sched.drain();
    expect(h.ledger.batch(id)?.status).toBe("closed");
    expect(snaps.removed).toHaveLength(1);
  });

  test("fleet report counts the freeze until the build only", async () => {
    const snaps = fakeSnapshots();
    const h = harness(snapped({}, ["a", "b", "c"]), undefined, undefined, { snapshot: snaps.ops });
    await h.tick();
    await toReady(h, ["a", "b"]);
    const id = h.ledger.activeBatch("t")?.id ?? 0;
    h.clock += 10 * 60_000; // build takes 10 min
    h.gateResults.push(ok("built"), ok("B1"));
    finishBatch(h, id);
    await h.tick();
    h.clock += 50 * 60_000; // QA takes 50 min
    const opened = h.ledger.batch(id)?.opened_at ?? 0;
    const r = buildReport(h.ledger, "t", 24 * 3_600_000, opened + 60 * 60_000);
    expect(r?.freeze_ms).toBe(10 * 60_000);
  });

  test("validation: snapshotDir outside cwd, links relative; {{batch.snapshot}} renders", () => {
    const base = { name: "x", cwd: "/repo/app", jobs: [] };
    const stage = (batch: Record<string, unknown>) => [{ id: "b", prompt: "p", batch }];
    expect(() => validatePipeline({ ...base, stages: stage({ snapshot: true, snapshotDir: "/repo/app/snaps" }) }, "/")).toThrow(/outside pipeline.cwd/);
    expect(() => validatePipeline({ ...base, stages: stage({ snapshot: true, snapshotLinks: ["../up"] }) }, "/")).toThrow(/relative path/);
    expect(() => validatePipeline({ ...base, stages: stage({ snapshot: true, snapshotLinks: ["/abs"] }) }, "/")).toThrow(/relative path/);
    const ok2 = validatePipeline({ ...base, stages: stage({ snapshot: true, snapshotDir: "snaps" }) }, "/somewhere");
    expect(ok2.stages[0]?.batch?.snapshotDir).toBe("/somewhere/snaps");
    const ctx = { pipeline: "x", job: { id: "j" }, stage: "s", prevSummary: "" };
    expect(render("[{{batch.snapshot}}]", { ...ctx, batch: { id: 1, jobs: [], fingerprint: null, snapshot: "/s" } })).toBe("[/s]");
    expect(render("[{{batch.snapshot}}]", { ...ctx, batch: { id: 1, jobs: [], fingerprint: null } })).toBe("[]");
  });
});
