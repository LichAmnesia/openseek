import { describe, expect, test } from "bun:test";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { runGate } from "../src/fleet/gate.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const job = (h: Harness, id: string) => h.ledger.job("t", id);
const evs = (h: Harness, id: string | undefined, kind: string) => h.ledger.events("t", id, 200).filter((e) => e.kind === kind);
const ok = { ok: true, code: 0, output: "fine", timedOut: false };
const bad = { ok: false, code: 3, output: "chrome: cannot load preview", timedOut: false };

/** build → qa (preflight). One job unless told otherwise. */
const p = (over = {}, jobs = ["a"]) =>
  pipeline({
    seats: 2,
    jobs: jobs.map((id) => ({ id })),
    stages: [
      { id: "build", prompt: "b" },
      { id: "qa", prompt: "q", role: "qa", preflight: "probe {{job.id}} {{stage.id}}" },
    ],
    ...over,
  });

async function toQa(h: Harness, ...ids: string[]): Promise<void> {
  await h.tick();
  for (const id of ids) h.finish(id, {});
  await h.sched.tick(); // advance to qa; preflight starts here, not settled
}

describe("stage preflight (F-2)", () => {
  test("a pass survives a capacity deferral: one probe, one launch once there is room", async () => {
    const probed: string[] = [];
    const h = harness(p({ kvBudgetTokens: 1000 }, ["a", "b"]), undefined, undefined, {
      runGate: async (cmd) => {
        probed.push(cmd);
        return ok;
      },
    });
    await h.tick();
    h.agents.updateRun(h.run("b"), { last_prompt_tokens: 5000 });
    h.finish("a", {});
    await h.tick(); // a advances to qa and probes
    await h.tick(); // pass in hand, but b's context is over the budget
    await h.tick();
    expect(probed).toEqual(["probe a qa"]);
    expect(job(h, "a")?.status).toBe("pending");
    h.finish("b", {});
    await h.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(probed.filter((c) => c === "probe a qa").length).toBe(1);
  });

  test("pass: probe runs before the worker with the gate's placeholders and env; the job waits meanwhile", async () => {
    const seen: Array<{ cmd: string; cwd: string; env: Record<string, string>; timeout: number }> = [];
    let release: (r: typeof ok) => void = () => {};
    const h = harness(p({ cwd: "/tmp" }), undefined, undefined, {
      runGate: (cmd, cwd, env, timeout) => {
        seen.push({ cmd, cwd, env, timeout });
        return new Promise((r) => {
          release = r;
        });
      },
    });
    await toQa(h, "a");
    expect(seen[0]?.cmd).toBe("probe a qa");
    expect(seen[0]?.env).toMatchObject({ FLEET_PIPELINE: "t", FLEET_JOB: "a", FLEET_STAGE: "qa" });
    expect(seen[0]?.timeout).toBe(5 * 60_000);
    expect(seen[0]?.cwd).toBe("/tmp");
    await h.sched.tick(); // still probing: no worker, no second probe
    expect(job(h, "a")?.status).toBe("pending");
    expect(h.launched.length).toBe(1);
    expect(seen.length).toBe(1);
    expect(h.sched.finished()).toBe(false);
    release(ok);
    await h.sched.drain();
    await h.sched.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(h.launched.length).toBe(2);
    expect(evs(h, "a", "preflight-pass").length).toBe(1);
    expect(seen.length).toBe(1);
  });

  test("a probing job keeps a seat free of other workers; the seat count never exceeds seats", async () => {
    let release: (r: typeof ok) => void = () => {};
    const h = harness(p({ seats: 1 }, ["a", "b"]), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    await toQa(h, "a");
    await h.sched.tick(); // later ticks too: the probe holds a's seat
    expect(job(h, "b")?.status).toBe("pending");
    expect(h.launched.length).toBe(1);
    release(ok);
    await h.sched.drain();
    await h.sched.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(job(h, "b")?.status).toBe("pending");
  });

  test("the seat a probe held goes to that job, ahead of a higher-priority job that arrived meanwhile", async () => {
    let release: (r: typeof ok) => void = () => {};
    const h = harness(
      pipeline({
        seats: 1,
        jobs: [{ id: "a" }, { id: "b" }],
        stages: [
          { id: "x", prompt: "x", preflight: "probe" },
          { id: "qa", prompt: "q", role: "qa" },
        ],
      }),
      undefined,
      undefined,
      {
        runGate: () =>
          new Promise((r) => {
            release = r;
          }),
      },
    );
    await h.sched.tick(); // a starts probing
    h.ledger.updateJob("t", "b", { stage_index: 1 }); // QA sorts first otherwise
    release(ok);
    await h.sched.drain();
    await h.sched.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(job(h, "b")?.status).toBe("pending");
  });

  test("fail: hold env_failed with the output, no worker, no attempt; resume and retry probe again", async () => {
    const h = harness(p({ envFailPauseAfter: 0, stages: [{ id: "build", prompt: "b" }, { id: "qa", prompt: "q", role: "qa", preflight: "probe", retries: 0 }] }));
    h.gateResults.push(bad);
    await toQa(h, "a");
    await h.sched.drain();
    await h.sched.tick();
    const j = job(h, "a");
    expect(j?.status).toBe("held");
    expect(j?.hold_kind).toBe("env_failed");
    expect(j?.hold_reason).toContain("chrome: cannot load preview");
    expect(j?.hold_reason).toContain("$ probe");
    expect(j?.attempts).toBe(0);
    expect(h.launched.length).toBe(1); // build only
    expect(h.holds).toContain("a:env_failed");
    for (const op of ["resume", "retry"] as const) {
      const gates = h.gates.length;
      h.gateResults.push(bad);
      h.ledger.addAction("t", op, "a", null);
      await h.tick();
      expect(h.gates.length).toBe(gates + 1);
      expect(job(h, "a")?.hold_kind).toBe("env_failed");
      expect(h.launched.length).toBe(1);
    }
    h.gateResults.push(ok);
    h.ledger.addAction("t", "resume", "a", "chrome fixed");
    await h.tick();
    await h.sched.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(h.launched.length).toBe(2);
  });

  test("N consecutive env_failed on one stage pause the fleet until root unpauses; a pass resets the streak", async () => {
    const h = harness(p({ seats: 2 }, ["a", "b", "c"]));
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    h.gateResults.push(bad);
    h.gateResults.push(ok);
    await h.sched.tick(); // a,b advance; a probes bad, b probes ok
    await h.sched.drain();
    await h.sched.tick();
    expect(job(h, "a")?.hold_kind).toBe("env_failed");
    expect(job(h, "b")?.status).toBe("running");
    expect(h.sched.paused).toBe(false);
    h.finish("b", {}); // b done; c builds, c probes bad → streak was reset by b's pass, so only 1
    await h.tick();
    h.finish("c", {});
    h.gateResults.push(bad);
    await h.tick();
    expect(job(h, "c")?.hold_kind).toBe("env_failed");
    expect(h.sched.paused).toBe(false);
    h.gateResults.push(bad);
    h.ledger.addAction("t", "resume", "c", null);
    await h.tick();
    expect(h.sched.paused).toBe(true);
    expect(h.sched.pauseReason).toBe("env_failed:qa");
    expect(evs(h, undefined, "env-pause").length).toBe(1);
    // Holds until root says so: time passing does not half-open it (only provider_outage auto-recovers).
    h.clock += 3_600_000;
    h.gateResults.push(ok);
    h.ledger.addAction("t", "resume", "c", null);
    await h.tick();
    expect(h.sched.paused).toBe(true);
    expect(job(h, "c")?.status).toBe("pending");
    expect(h.gates.filter((g) => g.startsWith("probe")).length).toBe(4); // nothing probed while paused
    h.ledger.addAction("t", "unpause", null, null);
    await h.tick();
    await h.sched.tick();
    expect(h.sched.paused).toBe(false);
    expect(job(h, "c")?.status).toBe("running");
  });

  test("envFailPauseAfter: 0 never pauses", async () => {
    const h = harness(p({ envFailPauseAfter: 0 }, ["a"]));
    for (let i = 0; i < 3; i++) h.gateResults.push(bad);
    await toQa(h, "a");
    await h.sched.drain();
    for (let i = 0; i < 2; i++) {
      h.gateResults.push(bad);
      h.ledger.addAction("t", "resume", "a", null);
      await h.tick();
    }
    expect(job(h, "a")?.hold_kind).toBe("env_failed");
    expect(h.sched.paused).toBe(false);
  });

  test("batch segment QA: probe sees the build; failure holds the job and the freeze lifts", async () => {
    const h = harness(
      pipeline({
        seats: 3,
        jobs: [{ id: "a" }, { id: "b" }],
        stages: [
          { id: "ENGINE", prompt: "e" },
          { id: "INT", prompt: "i", batch: { min: 2 }, fingerprint: "fp" },
          { id: "QA", prompt: "q", role: "qa", preflight: "probe {{job.id}} {{batch.fingerprint}}" },
        ],
      }),
    );
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick();
    const b = h.ledger.activeBatch("t");
    h.agents.updateRun(b?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "built" }) });
    h.gateResults.push({ ok: true, code: 0, output: "BUILD-1", timedOut: false }); // fingerprint
    await h.sched.tick();
    await h.sched.drain(); // batch-built
    h.gateResults.push(bad, ok);
    await h.tick(); // QA probes dispatched and settled
    expect(h.gates).toContain("probe a BUILD-1");
    expect(h.gates).toContain("probe b BUILD-1");
    expect(job(h, "a")?.hold_kind).toBe("env_failed");
    expect(job(h, "a")?.batch_id).toBe(null);
    expect(job(h, "b")?.status).toBe("running");
    expect(h.launched.filter((l) => l.name?.endsWith(":QA")).length).toBe(1);
    h.finish("b", {});
    h.gateResults.push({ ok: true, code: 0, output: "BUILD-1", timedOut: false }); // QA fingerprint re-check
    await h.tick();
    expect(job(h, "b")?.status).toBe("done");
    expect(h.ledger.activeBatch("t")).toBe(null);
  });

  test("a batch freeze arriving mid-probe discards the answer: the parked job probes again later", async () => {
    let release: (r: typeof ok) => void = () => {};
    const h = harness(p({ stages: [{ id: "build", prompt: "b" }, { id: "x", prompt: "x", preflight: "probe" }] }, ["a"]), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    await toQa(h, "a");
    h.ledger.updateJob("t", "a", { status: "parked" }); // what dispatch does when a batch opens
    release(ok);
    await h.sched.drain();
    expect(evs(h, "a", "preflight-pass").length).toBe(0);
  });

  test("validation: not on batch stages; timeout and pause-after are checked", () => {
    const v = (stage: Record<string, unknown>, top: Record<string, unknown> = {}) => validatePipeline({ name: "ok", cwd: "/", jobs: [], stages: [{ id: "s", prompt: "p", ...stage }], ...top }, "/");
    expect(() => v({ preflight: "x", batch: { min: 1 } })).toThrow(/not supported on batch/);
    expect(() => v({ preflight: "  " })).toThrow(/preflight/);
    expect(() => v({ preflight: "x", preflightTimeoutMin: 0 })).toThrow(/preflightTimeoutMin/);
    expect(() => v({}, { envFailPauseAfter: -1 })).toThrow(/envFailPauseAfter/);
    expect(v({ preflight: "x", preflightTimeoutMin: 2 }, { envFailPauseAfter: 3 }).stages[0]?.preflightTimeoutMin).toBe(2);
  });

  test("preflightTimeoutMin reaches the runner", async () => {
    const seen: number[] = [];
    const h = harness(pipeline({ jobs: [{ id: "a" }], stages: [{ id: "s", prompt: "p", preflight: "x", preflightTimeoutMin: 2 }] }), undefined, undefined, {
      runGate: async (_c, _cwd, _env, t) => {
        seen.push(t);
        return ok;
      },
    });
    await h.tick();
    expect(seen).toEqual([120_000]);
  });
});

describe("gate runner timeout", () => {
  test("a timeout also ends what the shell started, so it returns on time", async () => {
    // A preview server / Chrome started by the command keeps the output pipes open; killing only
    // the shell left the runner waiting for those children, so a preflight timeout did nothing.
    const t0 = Date.now();
    const r = await runGate("(sleep 20; echo late); echo end", "/tmp", {}, 200);
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
