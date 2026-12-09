import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agent/store.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { type PipelineDef, render, validatePipeline } from "../src/fleet/pipeline.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

// OB314 shape: SPEC (reports) → ENGINE (build-inputs) → INTEGRATE (batch: registry+build) → QA (fresh, repair → ENGINE).
function ob314(over: Partial<PipelineDef> = {}, jobs = ["a", "b", "c", "d"]) {
  return pipeline({
    seats: 3,
    backupRef: "refs/heads/fleet-backup",
    stages: [
      { id: "SPEC", prompt: "spec {{job.id}}", writes: "reports" },
      { id: "ENGINE", prompt: "engine {{job.id}}" },
      { id: "INTEGRATE", prompt: "integrate {{batch.jobs}}", batch: { min: 2, max: 3, maxWaitMin: 20 }, gate: "build", fingerprint: "fp" },
      { id: "QA", prompt: "qa {{job.id}} on {{batch.fingerprint}}", role: "qa", repair: "ENGINE" },
    ],
    jobs: jobs.map((id) => ({ id })),
    ...over,
  });
}

const st = (h: Harness, id: string) => {
  const j = h.ledger.job("t", id);
  return `${j?.status}@${j ? ["SPEC", "ENGINE", "INTEGRATE", "QA"][j.stage_index] : "?"}`;
};
const batch = (h: Harness) => h.ledger.activeBatch("t");
const runOf = (h: Harness, name: string) => h.launched.filter((l) => l.name === name).at(-1)?.id ?? "";
/** Finish the active batch's integrator run. */
const finishBatch = (h: Harness, r: Record<string, string> = {}) => {
  const b = batch(h);
  h.agents.updateRun(b?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "integrated", ...r }) });
};

/** Drive a, b to INTEGRATE (ready) while c, d are still upstream. */
async function toReady(h: Harness, ids: string[]) {
  for (const id of ids) {
    if (st(h, id) === "running@SPEC") h.finish(id, {});
  }
  await h.tick();
  for (const id of ids) {
    if (st(h, id) === "running@ENGINE") h.finish(id, {});
  }
  await h.tick();
}

describe("batch barrier", () => {
  test("opens at min, freezes build-inputs (parks), reports keep running, one integrator, QA on the build", async () => {
    const h = harness(ob314());
    h.gateResults.push(
      { ok: true, code: 0, output: "built", timedOut: false }, // INTEGRATE gate
      { ok: true, code: 0, output: "BUILD-1\n", timedOut: false }, // fingerprint
    );
    await h.tick(); // a b c on SPEC (3 seats)
    expect(["a", "b", "c", "d"].map((j) => st(h, j))).toEqual(["running@SPEC", "running@SPEC", "running@SPEC", "pending@SPEC"]);
    h.finish("a", {});
    h.finish("b", {});
    await h.tick(); // a b → ENGINE, d → SPEC
    h.finish("a", {});
    h.finish("b", {});
    await h.tick(); // a b ready at INTEGRATE → min=2 → batch opens; integrator launches (no writers running)
    const b = batch(h);
    expect(b?.status).toBe("building");
    expect(JSON.parse(b?.job_ids_json ?? "[]")).toEqual(["a", "b"]);
    expect(st(h, "a")).toBe("batched@INTEGRATE");
    const integ = h.launched.find((l) => l.name === `t:batch-${b?.id}:INTEGRATE`);
    expect(integ?.prompt).toContain("integrate a b");
    // c finishes SPEC during the freeze → its ENGINE (build-inputs) is parked, seat released
    h.finish("c", {});
    await h.tick();
    expect(st(h, "c")).toBe("parked@ENGINE");
    expect(st(h, "d")).toBe("running@SPEC"); // reports stage keeps running
    // build: gate + fingerprint → a b advance to QA with fresh workers
    finishBatch(h);
    await h.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("qa");
    expect(h.ledger.batch(b?.id ?? 0)?.fingerprint).toBe("BUILD-1");
    expect(st(h, "a")).toBe("running@QA");
    const qaA = runOf(h, "t:a:QA");
    expect(qaA).not.toBe(h.ledger.job("t", "a")?.impl_run_id); // independent worker
    expect(h.launched.find((l) => l.id === qaA)?.prompt).toContain("qa a on BUILD-1");
    expect(st(h, "c")).toBe("parked@ENGINE"); // still frozen during QA
    // QA a passes on the same build (fingerprint re-checked) → done; QA b passes → batch closes → c unparks
    h.gateResults.push({ ok: true, code: 0, output: "BUILD-1", timedOut: false });
    h.finish("a", {});
    await h.tick();
    expect(st(h, "a")).toBe("done@QA");
    h.gateResults.push({ ok: true, code: 0, output: "BUILD-1", timedOut: false });
    h.finish("b", {});
    await h.tick();
    expect(st(h, "b")).toBe("done@QA");
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("closed");
    expect(st(h, "c")).toBe("running@ENGINE");
    // Integrator ran once for the batch; backup snapshot after close
    expect(h.launched.filter((l) => l.name?.includes(":batch-")).length).toBe(1);
    expect(h.backups).toEqual(["refs/heads/fleet-backup fleet t: batch 1 closed (a b)"]);
    await h.sched.drain();
    const kinds = h.ledger.events("t", undefined, 200).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["batch-open", "batch-build", "batch-built", "park", "unpark", "batch-close", "backup"]));
  });

  test("never waits for in-flight work to settle: a draining batch blocks NEW build-inputs, so it cannot starve", async () => {
    // seats 3, min 2: a b ready while c is mid-ENGINE (a writer). The batch must wait for c only,
    // and no other job may start a build-inputs stage meanwhile.
    const h = harness(ob314({}, ["a", "b", "c", "d", "e"]));
    await h.tick(); // a b c SPEC
    h.finish("a", {});
    h.finish("b", {});
    h.finish("c", {});
    await h.tick(); // a b c ENGINE
    h.finish("a", {});
    h.finish("b", {});
    await h.tick(); // a b ready → batch opens draining (c still writing ENGINE); d e SPEC
    expect(batch(h)?.status).toBe("draining");
    expect(st(h, "c")).toBe("running@ENGINE");
    h.finish("d", {});
    await h.tick();
    expect(st(h, "d")).toBe("parked@ENGINE"); // no new writer during drain
    h.finish("c", {}); // c's ENGINE done → it reaches INTEGRATE → joins (max 3) → integrator launches
    await h.tick();
    const b = batch(h);
    expect(b?.status).toBe("building");
    expect(JSON.parse(b?.job_ids_json ?? "[]")).toEqual(["a", "b", "c"]);
  });

  test("a lone ready job waits while others can still arrive, opens once nothing is upstream", async () => {
    const h = harness(ob314({ seats: 1 }, ["a", "b"]));
    await h.tick();
    h.finish("a", {});
    await h.tick(); // a ENGINE (QA-first/further-first ordering keeps a going)
    h.finish("a", {});
    await h.tick(); // a ready; b upstream (pending SPEC) → no 1-job batch
    expect(batch(h)).toBeNull();
    expect(st(h, "b")).toBe("running@SPEC");
    h.clock += 21 * 60_000; // past maxWait but only 1 ready and b can still arrive
    await h.tick();
    expect(batch(h)).toBeNull();
    h.finish("b", {});
    await h.tick();
    h.finish("b", {});
    await h.tick(); // b ready → 2 ready ≥ min → opens with both
    expect(JSON.parse(batch(h)?.job_ids_json ?? "[]")).toEqual(["a", "b"]);
  });

  test("last straggler opens alone when nothing upstream remains (held jobs don't count)", async () => {
    const h = harness(ob314({ seats: 2 }, ["a", "b"]));
    await h.tick();
    h.finish("b", { status: "blocked", summary: "no source" });
    h.finish("a", {});
    await h.tick();
    expect(st(h, "b")).toBe("held@SPEC");
    h.finish("a", {});
    await h.tick();
    expect(JSON.parse(batch(h)?.job_ids_json ?? "[]")).toEqual(["a"]);
  });

  test("QA fail → repair on the impl thread (parked until the freeze lifts) → new batch, new build, new QA", async () => {
    const h = harness(ob314({ seats: 3 }, ["a", "b"]));
    await toReady(h, ["a", "b"]);
    await toReady(h, ["a", "b"]);
    const implA = h.ledger.job("t", "a")?.impl_run_id;
    h.gateResults.push({ ok: true, code: 0, output: "", timedOut: false }, { ok: true, code: 0, output: "B1", timedOut: false });
    finishBatch(h);
    await h.tick();
    expect(st(h, "a")).toBe("running@QA");
    h.finish("a", { status: "failed", summary: "copy button dead", details: "no clipboard write" });
    await h.tick();
    expect(st(h, "a")).toBe("parked@ENGINE"); // b's QA keeps the freeze
    h.gateResults.push({ ok: true, code: 0, output: "B1", timedOut: false });
    h.finish("b", {});
    await h.tick(); // batch closes → a unparks and continues its own thread
    expect(st(h, "a")).toBe("running@ENGINE");
    expect(h.continued.at(-1)?.id).toBe(implA ?? undefined);
    expect(h.continued.at(-1)?.text).toContain("no clipboard write");
    h.finish("a", {});
    await h.tick(); // a alone at INTEGRATE, nothing upstream → batch 2
    const b2 = batch(h);
    expect(b2?.id).toBe(2);
    expect(JSON.parse(b2?.job_ids_json ?? "[]")).toEqual(["a"]);
    h.gateResults.push({ ok: true, code: 0, output: "", timedOut: false }, { ok: true, code: 0, output: "B2", timedOut: false });
    finishBatch(h);
    await h.tick();
    expect(h.launched.find((l) => l.id === runOf(h, "t:a:QA"))?.prompt).toContain("on B2");
  });

  test("build changed under QA → hold uncertain; resume re-enters the batch stage", async () => {
    const h = harness(ob314({ seats: 3 }, ["a", "b"]));
    await toReady(h, ["a", "b"]);
    await toReady(h, ["a", "b"]);
    h.gateResults.push({ ok: true, code: 0, output: "", timedOut: false }, { ok: true, code: 0, output: "B1", timedOut: false });
    finishBatch(h);
    await h.tick();
    h.gateResults.push({ ok: true, code: 0, output: "B9", timedOut: false });
    h.finish("a", {});
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("uncertain");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("fingerprint changed");
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    expect(st(h, "a")).toBe("pending@INTEGRATE");
  });

  test("integrator gate fails → same integrator fixes; exhausted → whole batch held batch_failed, freeze lifts", async () => {
    const h = harness(ob314({ seats: 3 }, ["a", "b", "c"]));
    await toReady(h, ["a", "b"]);
    await toReady(h, ["a", "b"]);
    const b = batch(h);
    const integ = b?.run_id;
    h.gateResults.push({ ok: false, code: 1, output: "next build: module not found", timedOut: false });
    finishBatch(h);
    await h.tick();
    expect(h.continued.at(-1)?.id).toBe(integ ?? undefined);
    expect(h.continued.at(-1)?.text).toContain("module not found");
    for (let i = 0; i < 2; i++) {
      h.gateResults.push({ ok: false, code: 1, output: "still broken", timedOut: false });
      finishBatch(h);
      await h.tick();
    }
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("batch_failed");
    expect(batch(h)).toBeNull();
  });

  test("restart mid-batch: a new scheduler resumes the build and QA from the ledger", async () => {
    const ledger = new FleetLedger(":memory:");
    const agents = new AgentStore(":memory:");
    const h1 = harness(ob314({ seats: 3 }, ["a", "b"]), ledger, agents);
    await toReady(h1, ["a", "b"]);
    await toReady(h1, ["a", "b"]);
    finishBatch(h1);
    const h2 = harness(ob314({ seats: 3 }, ["a", "b"]), ledger, agents);
    h2.gateResults.push({ ok: true, code: 0, output: "", timedOut: false }, { ok: true, code: 0, output: "B1", timedOut: false });
    await h2.tick();
    expect(ledger.batch(1)?.status).toBe("qa");
    expect(st(h2, "a")).toBe("running@QA");
    expect(h2.launched.filter((l) => l.name?.includes(":batch-")).length).toBe(0); // no second integrator
  });

  test("provider outage on the integrator: no attempt spent, cooldown, continues the same integrator", async () => {
    const h = harness(ob314({ seats: 3 }, ["a", "b"]));
    await toReady(h, ["a", "b"]);
    await toReady(h, ["a", "b"]);
    const b = batch(h);
    h.agents.updateRun(b?.run_id ?? "", { status: "failed", error: "network: fetch failed" });
    await h.tick();
    expect(batch(h)?.status).toBe("draining");
    expect(batch(h)?.attempts).toBe(0);
    h.clock += 61_000;
    await h.tick();
    expect(batch(h)?.status).toBe("building");
    expect(h.continued.at(-1)?.id).toBe(b?.run_id ?? undefined);
  });
});

describe("pipeline v2 fields", () => {
  test("run-budget timeout on the integrator spends a batch attempt with a fresh worker", async () => {
    const h = harness(ob314({}, ["a", "b"]));
    await toReady(h, ["a", "b"]);
    await toReady(h, ["a", "b"]);
    const before = runOf(h, "t:batch-1:INTEGRATE");
    h.agents.updateRun(batch(h)?.run_id ?? "", { status: "failed", error: "timeout: run budget of 30m exhausted (in step 9)" });
    await h.tick();
    expect(batch(h)?.attempts).toBe(1);
    expect(runOf(h, "t:batch-1:INTEGRATE")).not.toBe(before);
    expect(h.continued.some((c) => c.id === before)).toBe(false);
  });

  test("batch / writes / fingerprint validation; fleet enables no-delete unless opted out", () => {
    const base = { name: "p", cwd: "/", jobs: [] };
    expect(() => validatePipeline({ ...base, stages: [{ id: "s", prompt: "p", writes: "shared" }] }, "/")).toThrow(/batch stages/);
    expect(() => validatePipeline({ ...base, stages: [{ id: "s", prompt: "p", fingerprint: "x" }] }, "/")).toThrow(/fingerprint/);
    expect(() => validatePipeline({ ...base, stages: [{ id: "s", prompt: "p", batch: { min: 5, max: 2 } }] }, "/")).toThrow(/min/);
    expect(() => validatePipeline({ ...base, backupRef: "main", stages: [{ id: "s", prompt: "p" }] }, "/")).toThrow(/backupRef/);
    expect(() => validatePipeline({ ...base, stages: [{ id: "s", prompt: "p", gateTimeoutMin: 0 }] }, "/")).toThrow(/gateTimeoutMin/);
    expect(validatePipeline({ ...base, stages: [{ id: "s", prompt: "p" }] }, "/").policy?.enableRules).toEqual(["no-delete"]);
    expect(validatePipeline({ ...base, policy: { allowRules: ["no-delete"] }, stages: [{ id: "s", prompt: "p" }] }, "/").policy?.enableRules).toBeUndefined();
  });

  test("jobsFrom imports manifest entries by filter", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-src-"));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ entries: [{ id: "RT-1", status: "PENDING", name: "A" }, { id: "RT-2", status: "DONE" }, { id: "RT-3", status: "EXTERNALLY_MANAGED", cwd: "/evil" }] }),
    );
    const d = validatePipeline(
      { name: "p", cwd: "/", stages: [{ id: "s", prompt: "p" }], jobsFrom: { file: "manifest.json", where: { status: ["PENDING", "EXTERNALLY_MANAGED"] } } },
      dir,
    );
    expect(d.jobs.map((j) => j.id)).toEqual(["RT-1", "RT-3"]);
    expect(d.jobs[0]?.name).toBe("A");
    expect(d.jobs[1]?.cwd).toBeUndefined(); // imported entries can't redirect the worker cwd
  });

  test("render batch placeholders", () => {
    expect(
      render("{{batch.id}}:{{batch.jobs}}:{{batch.size}}:{{batch.fingerprint}}", {
        pipeline: "p",
        job: { id: "batch-1" },
        stage: "s",
        prevSummary: "",
        batch: { id: 1, jobs: [{ id: "a" }, { id: "b" }], fingerprint: "F" },
      }),
    ).toBe("1:a b:2:F");
  });
});
