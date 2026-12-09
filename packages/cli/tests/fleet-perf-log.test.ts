// OB314 perf log (OPENSEEK-PERF-LOG.md): P1 time split, P2 stopping a batch / all workers, P3 cancel --wait, P5 status step.
import { describe, expect, test } from "bun:test";
import { formatAge } from "../src/agent/status.ts";
import { AgentStore } from "../src/agent/store.ts";
import { waitForRunEnd } from "../src/agent-cli.ts";
import { act, formatSnapshot, snapshot } from "../src/fleet/api.ts";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { buildReport, formatReport, parseSince } from "../src/fleet/report.ts";
import { runTimeSplit } from "../src/fleet/time-split.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const batched = (over = {}, jobs = ["a", "b", "c"]) =>
  pipeline({
    seats: 3,
    jobs: jobs.map((id) => ({ id })),
    stages: [
      { id: "BUILD", prompt: "b" },
      { id: "INTEGRATE", prompt: "i", gate: "gate", fingerprint: "fp", batch: { min: 2 } },
      { id: "QA", prompt: "q", role: "qa" },
    ],
    ...over,
  });

const daemon = (h: Harness) => {
  h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 3 });
  h.ledger.event("t", null, "daemon-up", {}, h.clock);
};

/** a, b reach the batch and its integrator is running; c is still in BUILD. */
async function building(h: Harness) {
  await h.tick();
  h.finish("a", {});
  h.finish("b", {});
  await h.tick();
  const b = h.ledger.batches("t").at(-1);
  expect(b?.status).toBe("draining"); // c is still writing
  h.finish("c", {});
  await h.tick();
  const built = h.ledger.batches("t").at(-1);
  expect(built?.status).toBe("building");
  return built?.id ?? 0;
}

const endRun = (h: Harness, id: string | null | undefined) => h.agents.updateRun(id ?? "", { status: "cancelled", ended_at: h.clock });

describe("P2: stopping a batch in one step", () => {
  test("cancel-batch: integrator cancelled, members held, no new batch until that integrator is gone", async () => {
    const h = harness(
      batched({
        stages: [
          { id: "BUILD", prompt: "b" },
          { id: "INTEGRATE", prompt: "i", batch: { min: 2, max: 2 } },
          { id: "QA", prompt: "q", role: "qa" },
        ],
      }),
    );
    await h.tick();
    for (const j of ["a", "b", "c"]) h.finish(j, {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    expect(b?.status).toBe("building");
    const integrator = b?.run_id;
    expect(h.ledger.job("t", "c")?.status).toBe("pending"); // over the batch's max: queued behind it

    await act(h.ledger, "t", { op: "cancel-batch", note: "wrong prompt" });
    await h.tick();
    expect(h.cancelled).toContain(integrator ?? "");
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("wrong prompt");
    await h.tick();
    expect(h.ledger.batches("t").length).toBe(1); // c does not open a batch over a live integrator

    endRun(h, integrator);
    await h.tick();
    expect(h.ledger.batches("t").length).toBe(2);
  });

  test("reject-batch fails the members at once; nothing to cancel is a clear answer", async () => {
    const h = harness(batched());
    const id = await building(h);
    const r = await act(h.ledger, "t", { op: "reject-batch", note: "dropped" });
    await h.tick();
    expect(r.ok).toBe(true);
    for (const j of ["a", "b", "c"]) {
      expect(h.ledger.job("t", j)?.status).toBe("failed");
      expect(h.ledger.job("t", j)?.batch_id).toBeNull();
    }
    expect(h.ledger.batch(id)?.status).toBe("failed");
    const last = h.ledger.events("t", undefined, 50).find((e) => e.kind === "action");
    expect(last?.data_json).toContain("3 job(s) rejected");

    const again = harness(batched());
    await again.tick();
    await act(again.ledger, "t", { op: "cancel-batch" });
    await again.tick();
    expect(again.ledger.events("t", undefined, 50).find((e) => e.kind === "action")?.data_json).toContain("no batch is being built");
  });

  test("a failed cancel leaves the batch as it was", async () => {
    const h = harness(batched());
    const id = await building(h);
    h.cancelError = "EPERM";
    await act(h.ledger, "t", { op: "cancel-batch" });
    await h.tick();
    expect(h.ledger.batch(id)?.status).toBe("building");
    expect(h.ledger.job("t", "a")?.status).toBe("batched");
    expect(h.ledger.events("t", undefined, 50).find((e) => e.kind === "action")?.data_json).toContain("not cancelled");
  });

  test("stop --cancel: job workers are cancelled, and the daemon drains instead of abandoning them", async () => {
    const h = harness(batched({}, ["a", "b"]));
    await h.tick();
    const runs = [h.run("a"), h.run("b")];
    await act(h.ledger, "t", { op: "stop-cancel" });
    await h.tick();
    expect(h.cancelled.sort()).toEqual([...runs].sort());
    expect(h.sched.stopRequested).toBe(true);
    expect(h.sched.exitNow).toBe(false);
    for (const r of runs) endRun(h, r);
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("cancelled");
    expect(h.ledger.jobs("t", "running")).toEqual([]);
  });

  test("stop --cancel: the integrator too, and a queued stop from before this daemon is ignored", async () => {
    const h = harness(batched());
    const id = await building(h);
    const run = h.ledger.batch(id)?.run_id;
    await act(h.ledger, "t", { op: "stop-cancel" });
    await h.tick();
    expect(h.cancelled).toContain(run ?? "");
    endRun(h, run);
    await h.tick();
    expect(h.ledger.batch(id)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.status).toBe("held");

    const late = harness(batched({}, ["a"]));
    late.ledger.addAction("t", "stop-cancel", null, null, late.clock - 1000, null);
    await late.tick();
    expect(late.sched.stopRequested).toBe(false);
    expect(late.cancelled).toEqual([]);
  });
});

describe("P5: status shows the batch's step and attempt", () => {
  test("integrator, then gate, with how long each has run", async () => {
    let release: (r: { ok: boolean; code: number; output: string; timedOut: boolean }) => void = () => {};
    const h = harness(batched(), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    daemon(h);
    const id = await building(h);
    h.clock += 120_000;
    let s = snapshot(h.ledger, "t", h.clock);
    expect(s?.batch?.step).toBe("integrator");
    expect(s?.batch?.step_age_ms).toBe(120_000);
    expect(formatSnapshot(s as never, formatAge)).toContain("building/integrator 2m of 2m");

    h.agents.updateRun(h.ledger.batch(id)?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "i" }) });
    await h.sched.tick(); // the gate starts and stays running
    h.clock += 60_000;
    s = snapshot(h.ledger, "t", h.clock);
    expect(s?.batch?.step).toBe("gate");
    expect(formatSnapshot(s as never, formatAge)).toContain("building/gate 1m of 3m");
    release({ ok: true, code: 0, output: "fine", timedOut: false });
  });
});

describe("P6: batch stage with a command instead of an integrator", () => {
  const stages = (over = {}) => [
    { id: "BUILD", prompt: "b" },
    { id: "INTEGRATE", run: "sync {{batch.jobs}}", gate: "gate", fingerprint: "fp", retries: 1, batch: { min: 2 }, ...over },
    { id: "QA", prompt: "q", role: "qa" },
  ];
  const ok = (output = "ok") => ({ ok: true, code: 0, output, timedOut: false });
  const bad = { ok: false, code: 2, output: "registry conflict", timedOut: false };

  test("command, gate, fingerprint in order, with no worker and no seat; the jobs go on to QA", async () => {
    const h = harness(batched({ stages: stages() as never, seats: 2 }, ["a", "b"]));
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    const launched = h.launched.length;
    h.gateResults.push(ok("registered a b"), ok("built"), ok("BUILD-1"));
    await h.tick(); // opens the batch
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    expect(b?.status).toBe("qa");
    expect(b?.run_id).toBeNull();
    expect(b?.fingerprint).toBe("BUILD-1");
    expect(h.gates.slice(-3)).toEqual(["sync a b", "gate", "fp"]);
    const qa = h.launched.slice(launched);
    expect(qa.length).toBe(2); // the two QA workers, no integrator
    expect(qa.every((r) => r.name?.includes(":QA"))).toBe(true);
    expect(h.gateCalls.at(-3)?.env).toMatchObject({ FLEET_BATCH_JOBS: "a b" });
  });

  test("failure retries, then holds the batch with the command's output", async () => {
    const h = harness(batched({ stages: stages() as never }, ["a", "b"]));
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    h.gateResults.push(bad, bad);
    for (let i = 0; i < 5; i++) await h.tick();
    expect(h.gates.filter((g) => g.startsWith("sync")).length).toBe(2);
    expect(h.ledger.batches("t").at(-1)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("registry conflict");
  });

  test("takes no seat: a full fleet does not hold it up", async () => {
    const h = harness(
      pipeline({
        seats: 2,
        jobs: ["a", "b", "c", "d"].map((id) => ({ id })),
        stages: [{ id: "SPEC", prompt: "s", writes: "reports" }, { id: "INTEGRATE", run: "sync {{batch.jobs}}", batch: { min: 3, maxWaitMin: 1 } }] as never,
      }),
    );
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick(); // c d take both seats
    h.clock += 61_000;
    await h.tick(); // the batch opens at its max wait, with no seat free
    await h.tick();
    expect(h.ledger.jobs("t", "running").length).toBe(2);
    expect(h.gates).toContain("sync a b");
  });

  test("status does not count the command as a seat", async () => {
    const h = harness(
      pipeline({
        seats: 2,
        jobs: ["a", "b", "c", "d"].map((id) => ({ id })),
        stages: [{ id: "SPEC", prompt: "s", writes: "reports" }, { id: "INTEGRATE", run: "sync", batch: { min: 3, maxWaitMin: 1 } }] as never,
      }),
      undefined,
      undefined,
      { runGate: () => new Promise(() => {}) },
    );
    daemon(h);
    await h.sched.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.sched.tick();
    h.clock += 61_000;
    await h.sched.tick();
    await h.sched.tick();
    const s = snapshot(h.ledger, "t", h.clock);
    expect(s?.batch?.step).toBe("run");
    expect(formatSnapshot(s as never, formatAge)).toContain("seats 2/");
  });

  test("run or prompt, on a batch stage", () => {
    expect(() => validatePipeline({ name: "ok", cwd: "/tmp", jobs: [], stages: [{ id: "s", run: "x" }] } as never, "/")).toThrow(/only for batch stages/);
    expect(() => validatePipeline({ name: "ok", cwd: "/tmp", jobs: [], stages: [{ id: "s", run: "x", prompt: "p", batch: { min: 2 } }] } as never, "/")).toThrow(/run or prompt/);
    expect(() => validatePipeline({ name: "ok", cwd: "/tmp", jobs: [], stages: [{ id: "s", batch: { min: 2 } }] } as never, "/")).toThrow(/prompt is required/);
    expect(() => validatePipeline({ name: "ok", cwd: "/tmp", jobs: [], stages: [{ id: "s", run: "x", batch: { min: 2 } }] } as never, "/")).not.toThrow();
  });

  test("cancel-batch while the command runs: it finishes, and no new batch opens until then", async () => {
    let release: (r: ReturnType<typeof ok>) => void = () => {};
    const h = harness(batched({ stages: [{ id: "BUILD", prompt: "b" }, { id: "INTEGRATE", run: "sync", batch: { min: 2, max: 2 } }, { id: "QA", prompt: "q", role: "qa" }] as never }), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    await h.sched.tick();
    for (const j of ["a", "b", "c"]) h.finish(j, {});
    await h.sched.tick(); // batch opens
    await h.sched.tick(); // command runs
    const b = h.ledger.batches("t").at(-1);
    expect(b?.status).toBe("building");
    await act(h.ledger, "t", { op: "cancel-batch" });
    await h.sched.tick();
    await h.sched.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("failed");
    expect(h.ledger.batches("t").length).toBe(1); // c waits for the command
    release(ok());
    await h.sched.drain();
    await h.sched.tick();
    expect(h.ledger.batches("t").length).toBe(2);
  });
});

describe("P1: where a stage's time went", () => {
  test("tools and first-token wait from the worker's events; only inside the stage's window", () => {
    const agents = new AgentStore(":memory:");
    const run = agents.createRun({ cwd: "/tmp", prompt: "x" });
    const ev = (ts: number, kind: string, data: unknown) => agents.appendEvent(run.id, kind, data, ts);
    ev(1000, "model-wait", { waitMs: 400 });
    ev(1500, "tool-call", { id: "t1", name: "bash" });
    ev(2000, "tool-result", { id: "t1", name: "bash" });
    ev(5000, "model-wait", { waitMs: 600 });
    ev(9000, "tool-call", { id: "late", name: "bash" }); // next stage of a carried thread
    ev(9500, "tool-result", { id: "late", name: "bash" });
    expect(runTimeSplit(agents, run.id, 0, 6000)).toEqual({ wall_ms: 6000, tool_ms: 500, wait_ms: 1000, model_ms: 4500 });
  });

  test("a tool still running when the run was cancelled counts as tool time, not model time", () => {
    const agents = new AgentStore(":memory:");
    const run = agents.createRun({ cwd: "/tmp", prompt: "x" });
    agents.appendEvent(run.id, "tool-call", { id: "s", name: "bash" }, 1000);
    expect(runTimeSplit(agents, run.id, 0, 241_000)).toEqual({ wall_ms: 241_000, tool_ms: 240_000, wait_ms: 0, model_ms: 1000 });
  });

  test("the report splits job stages and integrators when it has the worker store", async () => {
    const h = harness(batched());
    daemon(h);
    await h.tick();
    const run = h.run("a");
    h.agents.appendEvent(run, "tool-call", { id: "x", name: "read" }, h.clock + 1000);
    h.agents.appendEvent(run, "tool-result", { id: "x", name: "read" }, h.clock + 61_000);
    h.clock += 120_000;
    h.finish("a", {});
    h.finish("b", {});
    h.finish("c", {});
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", { status: "cancelled", ended_at: h.clock + 60_000 });
    h.clock += 60_000;
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock, h.agents);
    const build = r?.stages.find((s) => s.stage === "BUILD");
    expect(build?.time?.tool_ms).toBe(60_000);
    expect(r?.integrators[0]).toMatchObject({ stage: "INTEGRATE", runs: 1 });
    expect(formatReport(r as never)).toContain("first-token wait");
    // Without the store (HTTP, MCP) the report stays as it was.
    const plain = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(plain?.integrators).toEqual([]);
    expect(plain?.stages.find((s) => s.stage === "BUILD")?.time).toBeUndefined();
  });
});

describe("P3: agent cancel --wait", () => {
  test("returns the final status once the worker is gone, or null at the limit", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    store.updateRun(run.id, { status: "running", pid: process.pid });
    let sleeps = 0;
    const ended = await waitForRunEnd(store, run.id, 5000, async () => {
      sleeps += 1;
      if (sleeps === 2) store.updateRun(run.id, { status: "cancelled" });
    });
    expect(ended).toBe("cancelled");
    expect(sleeps).toBe(2);

    const stuck = store.createRun({ cwd: "/tmp", prompt: "y" });
    store.updateRun(stuck.id, { status: "running", pid: process.pid });
    expect(await waitForRunEnd(store, stuck.id, 400, async () => {})).toBeNull();
  });
});
