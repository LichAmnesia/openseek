// Regression tests from the Fleet scheduler review: snapshots, batch membership, env.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEnv } from "../src/agent/store.ts";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { gitSnapshots, snapshotPath, type SnapshotCreate, type SnapshotOps } from "../src/fleet/snapshot.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const ok = (output = "ok") => ({ ok: true, code: 0, output, timedOut: false });
const bad = { ok: false, code: 1, output: "env", timedOut: false };
const done = { status: "completed" as const, result_json: JSON.stringify({ status: "done", summary: "i" }) };
const kinds = (h: Harness) => h.ledger.events("t", undefined, 300).map((e) => e.kind);

function fakeSnaps(exists?: (root: string) => boolean) {
  const created: SnapshotCreate[] = [];
  const removed: string[] = [];
  const ops: SnapshotOps = {
    async create(i) {
      created.push(i);
      return { root: i.dir, cwd: i.dir, commit: `c${created.length}` };
    },
    async remove(_c, r) {
      removed.push(r);
    },
    ...(exists ? { exists } : {}),
  };
  return { created, removed, ops };
}

function snapPipe(extra: Array<Record<string, unknown>> = [], batch: Record<string, unknown> = {}, jobs = ["a"]) {
  return pipeline({
    seats: 5,
    stages: [
      { id: "ENGINE", prompt: "e" },
      { id: "INT", prompt: "i", batch: { min: jobs.length, max: 3, snapshot: true, ...batch }, gate: "build", fingerprint: "fp" },
      ...extra,
    ] as never,
    jobs: jobs.map((id) => ({ id })),
  });
}

/** All jobs through ENGINE and the integrator, gate and fingerprint passing. Returns the batch id. */
async function built(h: Harness, jobs = ["a"]): Promise<number> {
  await h.tick();
  for (const j of jobs) h.finish(j, {});
  await h.tick();
  const b = h.ledger.batches("t").at(-1);
  h.gateResults.push(ok("built"), ok("BUILD"));
  h.agents.updateRun(b?.run_id ?? "", done);
  await h.tick();
  return b?.id ?? 0;
}

function repo(realBase = true): { base: string; r: string } {
  const made = mkdtempSync(join(tmpdir(), "fleet-rev-"));
  const base = realBase ? realpathSync(made) : made;
  const r = join(base, "repo");
  mkdirSync(join(r, "hosting"), { recursive: true });
  writeFileSync(join(r, "hosting", "f"), "x");
  Bun.spawnSync(["git", "init", "-q"], { cwd: r });
  Bun.spawnSync(["git", "add", "-A"], { cwd: r });
  Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "i"], { cwd: r });
  return { base, r };
}

describe("#1 snapshot dir and the git toplevel", () => {
  test("the default dir works when pipeline.cwd is a repo subdirectory", async () => {
    const { r } = repo();
    const cwd = join(r, "hosting");
    const dir = snapshotPath({ name: "t", cwd } as never, { id: "I", batch: { snapshot: true } } as never, 1);
    expect(dir.startsWith(`${r}/`)).toBe(false);
    const info = await gitSnapshots.create({ cwd, dir, links: [], message: "m" });
    expect(info.root).toBe(dir);
    expect(info.cwd).toBe(join(dir, "hosting/"));
    await gitSnapshots.remove(cwd, info.root);
  });

  test("end to end: a batch on a repo subdirectory reaches QA", async () => {
    const { r } = repo();
    const h = harness(
      pipeline({ cwd: join(r, "hosting"), seats: 3, stages: [{ id: "i", prompt: "i", batch: { min: 1, snapshot: true } }, { id: "qa", prompt: "q", role: "qa" }], jobs: [{ id: "a" }] }),
      undefined,
      undefined,
      { snapshot: gitSnapshots },
    );
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("qa");
  });

  test("a symlinked cwd cannot slip a snapshot dir past the inside-the-work-tree check", async () => {
    const { base, r } = repo();
    const link = join(base, "link");
    symlinkSync(r, link);
    await expect(gitSnapshots.create({ cwd: join(link, "hosting"), dir: join(link, ".fleet-snapshots", "t", "batch-1"), links: [], message: "m" })).rejects.toThrow("inside the work tree");
  });

  test("fleet up refuses a snapshotDir inside the toplevel but outside cwd, also through a symlink", () => {
    const { base, r } = repo();
    const link = join(base, "link");
    symlinkSync(r, link);
    const def = (cwd: string, snapshotDir: string) => ({
      name: "t",
      cwd,
      stages: [{ id: "i", prompt: "i", batch: { min: 1, snapshot: true, snapshotDir } }],
      jobs: [{ id: "a" }],
    });
    expect(() => validatePipeline(def(join(r, "hosting"), join(r, "snaps")), "/")).toThrow(/outside/);
    expect(() => validatePipeline(def(join(link, "hosting"), join(link, "snaps")), "/")).toThrow(/outside/);
    expect(() => validatePipeline(def(join(link, "hosting"), join(base, "snaps")), "/")).not.toThrow();
  });
});

describe("#4 env_failed QA hold on an intact snapshot", () => {
  const qaProbe = [{ id: "QA", prompt: "q", role: "qa", preflight: "probe" }];

  async function envHeld(h: Harness, jobs = ["a"]): Promise<number> {
    await h.tick();
    for (const j of jobs) h.finish(j, {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push(ok("built"), ok("BUILD"), bad);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("env_failed");
    return b?.id ?? 0;
  }

  test("resume stays on that build: no new batch, no new integrator", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe(qaProbe), undefined, undefined, { snapshot: s.ops });
    const id = await envHeld(h);
    const launched = h.launched.length;
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    expect(h.ledger.batches("t").length).toBe(1);
    const j = h.ledger.job("t", "a");
    expect(j?.batch_id).toBe(id);
    expect(j?.status).toBe("running");
    expect(j?.stage_index).toBe(2);
    expect(h.launched.length).toBe(launched + 1);
    expect(h.launched.at(-1)?.name).toBe("t:a:QA");
    expect(runEnv(h.agents.getRun(h.run("a")) as never).FLEET_SNAPSHOT_DIR).toBe(s.created[0]?.dir);
  });

  test("the snapshot is gone: resume re-enters the batch stage, and the old batch does not linger", async () => {
    let there = true;
    const s = fakeSnaps(() => there);
    const h = harness(snapPipe(qaProbe), undefined, undefined, { snapshot: s.ops });
    const id = await envHeld(h);
    there = false;
    h.ledger.addAction("t", "resume", "a", null);
    await h.sched.tick();
    expect(h.ledger.batch(id)?.status).toBe("closed");
    expect(h.ledger.batch(id)?.snapshot_retired_at).not.toBe(null);
    expect(h.ledger.job("t", "a")?.batch_id).not.toBe(id);
    expect(h.ledger.batches("t").length).toBe(2); // the rebuild
  });

  test("an env-held member keeps the batch and its worktree; they go when it leaves", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe(qaProbe, {}, ["a", "b"]), undefined, undefined, { snapshot: s.ops });
    const id = await envHeld(h, ["a", "b"]); // both probed: a failed, b passed (probes start in job order)
    h.finish("b", {});
    h.gateResults.push(ok("BUILD"));
    await h.tick();
    expect(h.ledger.job("t", "b")?.status).toBe("done");
    expect(h.ledger.batch(id)?.status).toBe("qa");
    expect(s.removed).toEqual([]);
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    h.gateResults.push(ok("BUILD"));
    h.finish("a", {});
    await h.tick();
    await h.sched.drain();
    expect(h.ledger.batch(id)?.status).toBe("closed");
    expect(s.removed).toEqual([s.created[0]?.dir ?? ""]);
  }, 10_000);

  test("an in-place batch does not keep a held job: the freeze must lift", async () => {
    const h = harness(
      pipeline({ seats: 3, stages: [{ id: "INT", prompt: "i", batch: { min: 1 } }, { id: "QA", prompt: "q", role: "qa", preflight: "probe" }], jobs: [{ id: "a" }] }),
    );
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push(bad);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("env_failed");
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("closed");
  });
});

describe("#7 accept / skip on a held QA in a multi-QA segment", () => {
  const twoQa = [{ id: "QA1", prompt: "q1", role: "qa" }, { id: "QA2", prompt: "q2 at [{{batch.snapshot}}]", role: "qa" }];

  test("QA2 still runs on the batch's build while it exists", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe(twoQa, {}, ["a", "b"]), undefined, undefined, { snapshot: s.ops });
    const id = await built(h, ["a", "b"]);
    h.finish("a", { status: "blocked", summary: "blocked" });
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    h.ledger.addAction("t", "accept", "a", null);
    await h.tick();
    const qa2 = h.launched.find((l) => l.name === "t:a:QA2");
    expect(qa2?.prompt).toContain(s.created[0]?.dir ?? "?");
    expect(runEnv(h.agents.getRun(qa2?.id ?? "") as never).FLEET_SNAPSHOT_DIR).toBeTruthy();
    expect(h.ledger.job("t", "a")?.batch_id).toBe(id);
    // QA2 passing re-checks the fingerprint on that build.
    h.gateCalls.length = 0;
    h.gateResults.push(ok("BUILD"));
    h.finish("a", {});
    await h.tick();
    expect(h.gateCalls.find((c) => c.cmd === "fp")?.cwd).toBe(s.created[0]?.dir ?? "?");
  });

  test("skip works the same on an in-place batch still holding the freeze", async () => {
    const h = harness(
      pipeline({
        seats: 5,
        stages: [{ id: "E", prompt: "e" }, { id: "INT", prompt: "i", batch: { min: 2, max: 3 } }, { id: "QA1", prompt: "q1", role: "qa" }, { id: "QA2", prompt: "q2", role: "qa" }],
        jobs: [{ id: "a" }, { id: "b" }],
      }),
    );
    const id = await (async () => {
      await h.tick();
      h.finish("a", {});
      h.finish("b", {});
      await h.tick();
      const b = h.ledger.batches("t").at(-1);
      h.agents.updateRun(b?.run_id ?? "", done);
      await h.tick();
      return b?.id ?? 0;
    })();
    h.finish("a", { status: "blocked", summary: "x" });
    await h.tick();
    h.ledger.addAction("t", "skip", "a", null);
    await h.tick();
    expect(h.ledger.job("t", "a")?.stage_index).toBe(3);
    expect(h.ledger.job("t", "a")?.batch_id).toBe(id);
  });

  test("the batch has closed (the build is gone): accept re-enters the batch stage and says so", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe(twoQa), undefined, undefined, { snapshot: s.ops });
    const id = await built(h);
    h.finish("a", { status: "blocked", summary: "blocked" });
    await h.tick();
    expect(h.ledger.batch(id)?.status).toBe("closed"); // a was its only member
    const action = h.ledger.addAction("t", "accept", "a", null);
    await h.sched.tick();
    expect(h.ledger.action(action)?.result).toContain("re-entering batch stage INT");
    expect(h.ledger.batches("t").at(-1)?.id).not.toBe(id);
    expect(h.launched.find((l) => l.name === "t:a:QA2")).toBeUndefined();
  });

  test("accept past the end of the segment leaves the batch as before", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe([{ id: "QA", prompt: "q", role: "qa" }, { id: "AFTER", prompt: "a" }]), undefined, undefined, { snapshot: s.ops });
    await built(h);
    h.finish("a", { status: "blocked", summary: "blocked" });
    await h.tick();
    h.ledger.addAction("t", "accept", "a", null);
    await h.tick();
    expect(h.ledger.job("t", "a")?.stage_index).toBe(3);
    expect(h.ledger.job("t", "a")?.batch_id).toBe(null);
  });
});

describe("#8 one env for build, preflight, gate and re-check", () => {
  test("QA gate, preflight and fingerprint re-check get the batch; the re-check's env equals the build's", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe([{ id: "QA", prompt: "q", role: "qa", gate: "qa-gate", preflight: "probe" }], {}, ["a"]), undefined, undefined, { snapshot: s.ops });
    const id = await built(h);
    await h.tick();
    const buildFp = h.gateCalls.find((c) => c.cmd === "fp");
    const probe = h.gateCalls.find((c) => c.cmd === "probe");
    expect(buildFp?.env.FLEET_BATCH).toBe(String(id));
    expect(buildFp?.env.FLEET_BATCH_JOBS).toBe("a");
    expect(probe?.env.FLEET_BATCH).toBe(String(id));
    expect(probe?.env.FLEET_BATCH_JOBS).toBe("a");
    expect(probe?.env.FLEET_JOB).toBe("a");
    h.gateCalls.length = 0;
    h.gateResults.push(ok("qa"), ok("BUILD"));
    h.finish("a", {});
    await h.tick();
    const gate = h.gateCalls.find((c) => c.cmd === "qa-gate");
    const fp = h.gateCalls.find((c) => c.cmd === "fp");
    expect(gate?.env.FLEET_BATCH).toBe(String(id));
    expect(gate?.env.FLEET_BATCH_JOBS).toBe("a");
    expect(gate?.env.FLEET_SNAPSHOT_DIR).toBe(s.created[0]?.dir ?? "?");
    expect(gate?.env.FLEET_JOB).toBe("a");
    expect(fp?.env).toEqual(buildFp?.env ?? {});
  });

  test("an impl stage in the segment: its gate has the snapshot its run was given, and the run has the batch's env", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe([{ id: "NOTES", prompt: "n", writes: "reports", gate: "notes-gate" }]), undefined, undefined, { snapshot: s.ops });
    await built(h);
    const run = h.agents.getRun(h.run("a"));
    const env = runEnv(run as never);
    expect(env.FLEET_SNAPSHOT_DIR).toBeTruthy();
    expect(env.FLEET_BATCH_JOBS).toBe("a");
    h.gateCalls.length = 0;
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.drain();
    expect(h.gateCalls[0]?.cmd).toBe("notes-gate");
    expect(h.gateCalls[0]?.env.FLEET_SNAPSHOT_DIR).toBe(env.FLEET_SNAPSHOT_DIR);
  });
});

describe("#10 durable snapshot cleanup", () => {
  const qa = [{ id: "QA", prompt: "q", role: "qa" }];

  test("a closed batch whose removal was interrupted is removed by the next daemon, once", async () => {
    const hanging: SnapshotOps = { create: async (i) => ({ root: i.dir, cwd: i.dir, commit: "c" }), remove: () => new Promise<void>(() => {}) };
    const h = harness(snapPipe(), undefined, undefined, { snapshot: hanging });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push(ok("built"), ok("BUILD"));
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.sched.tick();
    await Bun.sleep(20);
    await h.sched.tick();
    await Bun.sleep(5);
    const row = h.ledger.batch(b?.id ?? 0);
    expect(row?.status).toBe("closed"); // removal in flight; the daemon exits (stop --now, crash)
    expect(row?.snapshot_retired_at).toBe(null);
    const s2 = fakeSnaps();
    const h2 = harness(snapPipe(), h.ledger, h.agents, { snapshot: s2.ops });
    await h2.tick();
    expect(s2.removed).toEqual([row?.snapshot_root ?? "?"]);
    expect(h.ledger.batch(b?.id ?? 0)?.snapshot_retired_at).not.toBe(null);
    const s3 = fakeSnaps();
    const h3 = harness(snapPipe(), h.ledger, h.agents, { snapshot: s3.ops });
    await h3.tick();
    expect(s3.removed).toEqual([]);
  });

  test("teardown interrupted before it finished runs again on the next daemon", async () => {
    let gates = 0;
    const s = fakeSnaps();
    const h = harness(snapPipe([], { snapshotTeardown: "kill-preview" }), undefined, undefined, {
      snapshot: s.ops,
      runGate: (cmd) => {
        if (cmd === "kill-preview") {
          gates += 1;
          return new Promise(() => {});
        }
        return Promise.resolve(ok("B"));
      },
    });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.sched.tick();
    await Bun.sleep(5);
    await h.sched.tick();
    await Bun.sleep(5);
    expect(gates).toBe(1);
    expect(h.ledger.batch(b?.id ?? 0)?.snapshot_teardown_at).toBe(null);
    const h2 = harness(snapPipe([], { snapshotTeardown: "kill-preview" }), h.ledger, h.agents, { snapshot: s.ops });
    await h2.tick();
    expect(h2.gates.filter((g) => g === "kill-preview").length).toBe(1);
    expect(s.removed).toEqual([h.ledger.batch(b?.id ?? 0)?.snapshot_root ?? "?"]);
  });

  test("a held member: the preview stops, the worktree stays; when the job moves on it goes", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe(qa, { snapshotTeardown: "kill-preview" }), undefined, undefined, { snapshot: s.ops });
    const id = await built(h);
    h.gateCalls.length = 0;
    h.finish("a", { status: "blocked", summary: "no" });
    await h.tick();
    await h.sched.drain();
    expect(h.ledger.batch(id)?.status).toBe("closed");
    expect(h.gateCalls.filter((c) => c.cmd === "kill-preview").length).toBe(1);
    expect(h.ledger.batch(id)?.snapshot_teardown_at).not.toBe(null);
    expect(s.removed).toEqual([]);
    expect(kinds(h)).toContain("snapshot-kept");
    expect(kinds(h).filter((k) => k === "snapshot-kept").length).toBe(1);
    // Root resumes: a new batch rebuilds, and the old worktree no longer serves anybody.
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    await h.sched.drain();
    await h.sched.tick();
    await h.sched.drain();
    expect(s.removed).toEqual([s.created[0]?.dir ?? "?"]);
    expect(h.gateCalls.filter((c) => c.cmd === "kill-preview").length).toBe(1); // not twice
  });

  test("a failed batch: the preview stops, the worktree stays", async () => {
    const s = fakeSnaps();
    const p = snapPipe(qa, { snapshotTeardown: "kill-preview" });
    (p.def.stages[1] as { retries?: number }).retries = 0;
    const h = harness(p, undefined, undefined, { snapshot: s.ops });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push({ ok: false, code: 1, output: "type error", timedOut: false });
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    await h.sched.drain();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("failed");
    expect(h.gateCalls.filter((c) => c.cmd === "kill-preview").length).toBe(1);
    expect(s.removed).toEqual([]);
    expect(h.ledger.job("t", "a")?.status).toBe("held");
  });

  test("a job held on a later stage does not keep this batch's worktree", async () => {
    const s = fakeSnaps();
    const h = harness(snapPipe([...qa, { id: "AFTER", prompt: "a" }], {}, ["a", "b"]), undefined, undefined, { snapshot: s.ops });
    const id = await built(h, ["a", "b"]);
    h.gateResults.push(ok("BUILD"));
    h.finish("a", {});
    await h.tick();
    h.finish("a", { status: "blocked", summary: "later" }); // a is past the segment, held on AFTER
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    h.gateResults.push(ok("BUILD"));
    h.finish("b", {});
    await h.tick();
    await h.sched.drain();
    expect(h.ledger.batch(id)?.status).toBe("closed");
    expect(s.removed).toEqual([s.created[0]?.dir ?? "?"]);
  });

  test("drain waits for work that starts while it waits, so nothing runs on a closed ledger", async () => {
    let resolveRemove: () => void = () => {};
    const removed: string[] = [];
    const ops: SnapshotOps = {
      create: async (i) => ({ root: i.dir, cwd: i.dir, commit: "c" }),
      remove: (_c, r) =>
        new Promise<void>((res) => {
          resolveRemove = () => {
            removed.push(r);
            res();
          };
        }),
    };
    const h = harness(snapPipe([], { snapshotTeardown: "kill-preview" }), undefined, undefined, { snapshot: ops });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push(ok("built"), ok("BUILD"));
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.sched.tick(); // gate in flight; closing comes later, inside the drain
    let drained = false;
    const d = h.sched.drain().then(() => {
      drained = true;
    });
    await Bun.sleep(30);
    expect(drained).toBe(false);
    resolveRemove();
    await d;
    expect(removed.length).toBe(1);
    expect(h.ledger.batch(b?.id ?? 0)?.snapshot_retired_at).not.toBe(null);
  });

  test("drain keeps waiting while finishing work starts more work", async () => {
    const h = harness(snapPipe());
    const gates = (h.sched as unknown as { gates: Map<string, Promise<void>> }).gates;
    const track = (k: string, p: Promise<void>) => gates.set(k, p.finally(() => gates.delete(k)));
    const order: string[] = [];
    track(
      "one",
      (async () => {
        await Bun.sleep(1);
        track(
          "two",
          (async () => {
            await Bun.sleep(1);
            track(
              "three",
              (async () => {
                await Bun.sleep(5);
                order.push("three");
              })(),
            );
          })(),
        );
      })(),
    );
    await h.sched.drain();
    expect(order).toEqual(["three"]);
  });

  test("a failed removal is reported and retried, not forgotten", async () => {
    let fail = true;
    const removed: string[] = [];
    const ops: SnapshotOps = {
      create: async (i) => ({ root: i.dir, cwd: i.dir, commit: "c" }),
      remove: async (_c, r) => {
        if (fail) throw new Error("locked");
        removed.push(r);
      },
    };
    const h = harness(snapPipe(), undefined, undefined, { snapshot: ops });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.gateResults.push(ok("built"), ok("BUILD"));
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    await h.sched.drain();
    expect(kinds(h)).toContain("snapshot-remove-failed");
    expect(h.ledger.batch(b?.id ?? 0)?.snapshot_retired_at).toBe(null);
    await h.tick();
    expect(kinds(h).filter((k) => k === "snapshot-remove-failed").length).toBe(1); // backing off
    fail = false;
    h.clock += 5 * 60_000;
    await h.tick();
    expect(removed.length).toBe(1);
    expect(h.ledger.batch(b?.id ?? 0)?.snapshot_retired_at).not.toBe(null);
  });

  test("a snapshot that fails after its worktree was added leaves no worktree nobody knows about", async () => {
    const { base, r } = repo();
    const dir = join(base, "s1");
    await expect(gitSnapshots.create({ cwd: r, dir, links: ["nope"], message: "m" })).rejects.toThrow(/does not exist/);
    expect(existsSync(dir)).toBe(false);
    const listed = Bun.spawnSync(["git", "worktree", "list"], { cwd: r }).stdout.toString();
    expect(listed).not.toContain("s1");
  });

  test("a worktree someone already removed is just marked: no teardown, no git", async () => {
    const s = fakeSnaps(() => false);
    const h = harness(snapPipe([], { snapshotTeardown: "kill-preview" }), undefined, undefined, { snapshot: s.ops });
    const id = await built(h);
    await h.sched.drain();
    expect(h.gates.filter((g) => g === "kill-preview")).toEqual([]);
    expect(s.removed).toEqual([]);
    expect(h.ledger.batch(id)?.snapshot_retired_at).not.toBe(null);
  });

  test("real git: the removed worktree is gone from disk after a daemon that never ran it", async () => {
    const { base, r } = repo();
    const snaps = join(base, "snaps");
    const def = () => pipeline({ cwd: r, seats: 3, stages: [{ id: "i", prompt: "i", batch: { min: 1, snapshot: true, snapshotDir: snaps } }], jobs: [{ id: "a" }] });
    const noRemove: SnapshotOps = { create: gitSnapshots.create, remove: () => new Promise<void>(() => {}), exists: gitSnapshots.exists as never };
    const h = harness(def(), undefined, undefined, { snapshot: noRemove });
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.sched.tick();
    await Bun.sleep(300);
    const root = h.ledger.batch(b?.id ?? 0)?.snapshot_root ?? "";
    await h.sched.tick();
    expect(existsSync(root)).toBe(true);
    const h2 = harness(def(), h.ledger, h.agents, { snapshot: gitSnapshots });
    await h2.sched.tick();
    await h2.sched.drain();
    expect(existsSync(root)).toBe(false);
  });
});
