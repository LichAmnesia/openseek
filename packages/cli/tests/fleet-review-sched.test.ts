// Regression tests from the Fleet scheduler review: holds, root actions, carry, capacity, probes.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addColumn, runEnv } from "../src/agent/store.ts";
import { endpointHolders, resolveEndpoint } from "../src/fleet/capacity.ts";
import { runDaemon } from "../src/fleet/daemon.ts";
import { type DrainWait, drainWaits, formatWaits, watchDrain } from "../src/fleet/drain.ts";
import type { GateResult } from "../src/fleet/gate.ts";
import { buildReport } from "../src/fleet/report.ts";
import type { SnapshotOps } from "../src/fleet/snapshot.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const ok = (output = "ok"): GateResult => ({ ok: true, code: 0, output, timedOut: false });
const done = { status: "completed" as const, result_json: JSON.stringify({ status: "done", summary: "i" }) };
const kinds = (h: Harness) => h.ledger.events("t", undefined, 300).map((e) => e.kind);
const fakeOps: SnapshotOps = { create: async (i) => ({ root: i.dir, cwd: i.dir, commit: "c" }), remove: async () => {} };

describe("#2 integrator provider failures", () => {
  test("past MAX_OUTAGES the batch fails, the jobs hold, the freeze lifts", async () => {
    const h = harness(pipeline({ seats: 5, stages: [{ id: "i", prompt: "i", batch: { min: 1 } }], jobs: [{ id: "a" }] }));
    await h.tick();
    let b = h.ledger.batches("t").at(-1);
    let n = 0;
    for (; n < 40; n++) {
      b = h.ledger.batch(b?.id ?? 0) ?? undefined;
      if (b?.status !== "building") break;
      h.agents.updateRun(b.run_id ?? "", { status: "failed", error: "provider: 503" });
      await h.sched.tick();
      h.clock += 10 * 60_000;
      await h.sched.tick();
      await h.sched.tick();
    }
    expect(n).toBeLessThanOrEqual(31);
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("batch_failed");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("provider outages");
    expect(h.ledger.activeBatch("t")).toBe(null);
  });

  test("the counter is per batch: one blip counts and cools down", async () => {
    const h = harness(pipeline({ seats: 5, stages: [{ id: "i", prompt: "i", batch: { min: 1 } }], jobs: [{ id: "a" }] }));
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", { status: "failed", error: "provider: 503" });
    await h.sched.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.outages).toBe(1);
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("draining");
    expect(h.ledger.batch(b?.id ?? 0)?.not_before).toBeGreaterThan(h.clock);
  });
});

describe("#3 reject on a running job", () => {
  const twoJobs = () => harness(pipeline({ seats: 5, stages: [{ id: "e", prompt: "e" }, { id: "i", prompt: "i", batch: { min: 1 } }], jobs: [{ id: "a" }, { id: "b" }] }));

  test("cancels the run; the job stays counted and the integrator waits until the worker is gone", async () => {
    const h = twoJobs();
    await h.tick();
    h.finish("a", {});
    await h.sched.tick(); // a ready, batch opens, b's writer still running → draining
    const batch = h.ledger.batches("t").at(-1);
    expect(batch?.status).toBe("draining");
    const worker = h.run("b");
    const action = h.ledger.addAction("t", "reject", "b", "bad idea");
    await h.sched.tick();
    expect(h.cancelled).toEqual([worker]);
    expect(h.ledger.action(action)?.result).toContain("cancel");
    expect(h.ledger.job("t", "b")?.status).toBe("running");
    expect(h.ledger.batch(batch?.id ?? 0)?.status).toBe("draining");
    expect(drainWaits(h.ledger, h.agents, "t", h.clock).map((w: DrainWait) => w.job)).toContain("b");
    await h.sched.tick();
    expect(h.cancelled).toEqual([worker]); // once
    h.agents.updateRun(worker, { status: "cancelled" });
    await h.sched.tick();
    const j = h.ledger.job("t", "b");
    expect(j?.status).toBe("failed");
    expect(j?.hold_reason).toBe("bad idea");
    expect(j?.reject_note).toBe(null);
    expect(kinds(h)).toContain("job-rejected");
    const sr = h.ledger.latestStageRun("t", "b");
    expect(sr?.status).toBe("cancelled");
    expect(sr?.ended_at).toBe(h.clock);
    expect(h.ledger.batch(batch?.id ?? 0)?.status).toBe("building");
    expect(h.holds).toEqual([]); // cancelled by root's own action: not a new hold
  });

  test("the worker had finished and its gate is running: the gate's verdict does not advance the job", async () => {
    let release: (g: GateResult) => void = () => {};
    const h = harness(pipeline({ seats: 2, stages: [{ id: "s", prompt: "s", gate: "g" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }] }), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    await h.tick();
    const run = h.run("a");
    h.finish("a", {});
    await h.sched.tick(); // gate in flight
    h.ledger.addAction("t", "reject", "a", null);
    await h.sched.tick();
    expect(h.cancelled).toEqual([]); // nothing to cancel
    expect(h.ledger.job("t", "a")?.status).toBe("running"); // the gate is still running in the work tree
    release(ok());
    await h.sched.drain();
    await h.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.stage_index).toBe(0);
    expect(h.ledger.latestStageRun("t", "a")?.status).toBe("cancelled");
    expect(h.ledger.latestStageRun("t", "a")?.run_id).toBe(run);
  });

  test("a job already being rejected is not cancelled twice; other ops are refused meanwhile", async () => {
    const h = twoJobs();
    await h.tick();
    h.ledger.addAction("t", "reject", "a", null);
    await h.sched.tick();
    const again = h.ledger.addAction("t", "reject", "a", null);
    const accept = h.ledger.addAction("t", "accept", "a", null);
    await h.sched.tick();
    expect(h.ledger.action(again)?.result).toContain("already");
    expect(h.ledger.action(accept)?.result).toContain("running");
    expect(h.cancelled.length).toBe(1);
  });

  test("cancellation impossible: refused with the reason; nothing changes", async () => {
    const h = twoJobs();
    await h.tick();
    h.cancelError = "EPERM";
    const action = h.ledger.addAction("t", "reject", "a", null);
    await h.sched.tick();
    expect(h.ledger.action(action)?.result).toContain("EPERM");
    expect(h.ledger.job("t", "a")?.status).toBe("running");
    expect(h.ledger.job("t", "a")?.reject_note).toBe(null);
  });

  test("a restarted daemon finishes a reject that was in progress", async () => {
    const h = twoJobs();
    await h.tick();
    const run = h.run("a");
    h.ledger.addAction("t", "reject", "a", "no");
    await h.sched.tick();
    h.agents.updateRun(run, { status: "cancelled" });
    const h2 = harness(pipeline({ seats: 5, stages: [{ id: "e", prompt: "e" }, { id: "i", prompt: "i", batch: { min: 1 } }], jobs: [{ id: "a" }, { id: "b" }] }), h.ledger, h.agents);
    await h2.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
  });

  test("a held job is rejected at once, as before", async () => {
    const h = harness(pipeline({ seats: 1, stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "a" }] }));
    await h.tick();
    h.finish("a", { status: "blocked", summary: "x" });
    await h.tick();
    h.ledger.addAction("t", "reject", "a", null);
    await h.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
    expect(h.cancelled).toEqual([]);
  });
});

describe("#5 integrator admission", () => {
  test("a retry continuing a huge thread is admitted by that thread's size: fresh when only that fits", async () => {
    const h = harness(
      pipeline({
        seats: 5,
        kvBudgetTokens: 100_000,
        stages: [{ id: "e", prompt: "e", writes: "reports" }, { id: "i", prompt: "i", batch: { min: 2, max: 2 }, gate: "g", retries: 3 }],
        jobs: [{ id: "a" }, { id: "b" }, { id: "c" }],
      }),
    );
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick();
    const batch = h.ledger.batches("t").at(-1);
    expect(batch?.status).toBe("building");
    h.agents.updateRun(h.run("c"), { last_prompt_tokens: 50_000 });
    h.agents.updateRun(batch?.run_id ?? "", { ...done, last_prompt_tokens: 300_000 });
    h.gateResults.push({ ok: false, code: 1, output: "no", timedOut: false });
    await h.sched.tick();
    await h.sched.drain();
    await h.sched.tick();
    expect(h.continued.map((c) => c.id)).not.toContain(batch?.run_id ?? "?");
    const after = h.ledger.batch(batch?.id ?? 0);
    expect(after?.status).toBe("building");
    expect(after?.run_id).not.toBe(batch?.run_id);
    expect(kinds(h)).toContain("carry-budget");
    expect(h.launched.at(-1)?.prompt).toContain("no"); // the gate output came along
  });

  test("a retry whose thread fits still continues it", async () => {
    const h = harness(
      pipeline({
        seats: 5,
        kvBudgetTokens: 100_000,
        stages: [{ id: "e", prompt: "e", writes: "reports" }, { id: "i", prompt: "i", batch: { min: 1, max: 1 }, gate: "g", retries: 3 }],
        jobs: [{ id: "a" }],
      }),
    );
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const batch = h.ledger.batches("t").at(-1);
    h.agents.updateRun(batch?.run_id ?? "", { ...done, last_prompt_tokens: 50_000 });
    h.gateResults.push({ ok: false, code: 1, output: "no", timedOut: false });
    await h.tick();
    expect(h.continued.map((c) => c.id)).toContain(batch?.run_id ?? "?");
  });

  test("the rendered prompt counts, not the template", async () => {
    const huge = "x".repeat(60_000); // 20K tokens once {{batch.json}} is rendered
    const h = harness(
      pipeline({
        seats: 5,
        kvBudgetTokens: 20_000,
        stages: [{ id: "e", prompt: "e", writes: "reports" }, { id: "i", prompt: "{{batch.json}}", batch: { min: 1, max: 1 } }],
        jobs: [{ id: "a", huge }, { id: "c" }],
      }),
    );
    await h.tick();
    h.agents.updateRun(h.run("c"), { last_prompt_tokens: 5_000 });
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    const batch = h.ledger.batches("t").at(-1);
    expect(batch?.status).toBe("draining"); // 5K in flight + 28K rendered > 20K
    h.finish("c", { status: "blocked", summary: "x" });
    await h.sched.tick();
    await h.sched.tick();
    expect(h.ledger.batch(batch?.id ?? 0)?.status).toBe("building"); // an idle fleet runs one
  });
});

describe("#6 outage allowance", () => {
  test("resume after an outage hold grants a new allowance with a cooldown", async () => {
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "a" }] }));
    await h.tick();
    h.ledger.updateJob("t", "a", { outages: 30 });
    h.finish("a", "failed");
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("run_failed");
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("running");
    h.finish("a", "failed");
    await h.tick();
    const j = h.ledger.job("t", "a");
    expect(j?.status).toBe("pending");
    expect(j?.outages).toBe(1);
  });

  test("advancing to the next stage starts the count over", async () => {
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }] }));
    await h.tick();
    h.ledger.updateJob("t", "a", { outages: 29 });
    h.finish("a", {});
    await h.tick();
    expect(h.ledger.job("t", "a")?.stage_index).toBe(1);
    expect(h.ledger.job("t", "a")?.outages).toBe(0);
  });
});

describe("#9 graceful stop and a Chrome that is still starting", () => {
  const stagesWithBrowser = [{ id: "build", prompt: "b" }, { id: "qa", prompt: "q", role: "qa" as const, browser: true }];
  function starting() {
    let resolveReady: (u: string) => void = () => {};
    const stopped: string[] = [];
    const b = {
      spawn: () => ({ pid: process.pid, userDataDir: "/tmp/fake-x", ready: new Promise<string>((r) => (resolveReady = r)) }),
      stop: async (_p: number, d: string) => {
        stopped.push(d);
      },
    };
    return { b, stopped, ready: () => resolveReady("ws://x") };
  }

  test("stop action: it is stopped once ready, inside the drain", async () => {
    const { b, stopped, ready } = starting();
    const h = harness(pipeline({ stages: stagesWithBrowser, jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    expect(h.ledger.browsers("t").length).toBe(1);
    h.ledger.addAction("t", "stop", null, null, h.clock + 1);
    await h.sched.tick();
    expect(drainWaits(h.ledger, h.agents, "t", h.clock)).toEqual([]); // the daemon loop now breaks and calls drain()
    ready();
    await h.sched.drain();
    expect(stopped).toEqual(["/tmp/fake-x"]);
    expect(h.ledger.browsers("t")).toEqual([]);
  });

  test("it goes as soon as it is ready, without waiting for another sweep", async () => {
    const { b, stopped, ready } = starting();
    const h = harness(pipeline({ stages: stagesWithBrowser, jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    h.ledger.addAction("t", "stop", null, null, h.clock + 1);
    await h.sched.tick();
    ready();
    await Bun.sleep(5);
    expect(stopped).toEqual(["/tmp/fake-x"]);
  });

  test("SIGTERM with a Chrome already up and still unbound: the final sweep takes it", async () => {
    const { b, stopped, ready } = starting();
    const h = harness(pipeline({ stages: stagesWithBrowser, jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    ready();
    await h.sched.drain();
    expect(h.ledger.browsers("t").length).toBe(1);
    h.sched.stopRequested = true; // what runDaemon does on the way out; no tick follows
    await h.sched.drain();
    expect(stopped).toEqual(["/tmp/fake-x"]);
  });

  test("SIGTERM: the daemon stops it too", async () => {
    const { b, stopped, ready } = starting();
    const h = harness(pipeline({ stages: stagesWithBrowser, jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    const d = runDaemon({ ledger: h.ledger, agents: h.agents, sched: h.sched, added: 0, tickMs: 5, log: () => {} });
    await Bun.sleep(20);
    process.emit("SIGTERM");
    await Bun.sleep(20);
    ready();
    await d;
    expect(stopped).toEqual(["/tmp/fake-x"]);
    expect(h.ledger.browsers("t")).toEqual([]);
  });

  test("a Chrome ready for a job still waiting on it survives the drain", async () => {
    const { b, stopped, ready } = starting();
    const h = harness(pipeline({ stages: stagesWithBrowser, jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    ready();
    await h.sched.drain();
    expect(stopped).toEqual([]);
    expect(h.ledger.browsers("t").length).toBe(1);
  });
});

describe("#11 carry and stale env / roots", () => {
  test("after an impl browser stage the next stage does not inherit the dead FLEET_CDP_URL", async () => {
    const b = { spawn: () => ({ pid: process.pid, userDataDir: "/tmp/fake-y", ready: Promise.resolve("ws://dead") }), stop: async () => {} };
    const h = harness(pipeline({ stages: [{ id: "drive", prompt: "d", browser: true }, { id: "next", prompt: "n" }], jobs: [{ id: "a" }] }), undefined, undefined, { browser: b });
    await h.tick();
    await h.tick();
    const first = h.run("a");
    expect(runEnv(h.agents.getRun(first) as never).FLEET_CDP_URL).toBe("ws://dead");
    h.finish("a", {});
    await h.tick();
    await h.tick();
    const cur = h.ledger.latestStageRun("t", "a");
    expect(cur?.stage).toBe("next");
    expect(cur?.run_id).not.toBe(first);
    expect(runEnv(h.agents.getRun(cur?.run_id ?? "") as never).FLEET_CDP_URL).toBeUndefined();
    expect(kinds(h)).toContain("carry-env");
    expect(h.launched.at(-1)?.prompt).toContain("previous session"); // the hand-off
  });

  test("leaving a segment impl stage: no snapshot env or write root carried along", async () => {
    const h = harness(
      pipeline({
        seats: 3,
        stages: [
          { id: "i", prompt: "i", batch: { min: 1, snapshot: true } },
          { id: "notes", prompt: "n", writes: "reports" },
          { id: "next", prompt: "x" },
        ],
        jobs: [{ id: "a" }],
      }),
      undefined,
      undefined,
      { snapshot: fakeOps },
    );
    await h.tick();
    const b = h.ledger.batches("t").at(-1);
    h.agents.updateRun(b?.run_id ?? "", done);
    await h.tick();
    const notes = h.run("a");
    expect(runEnv(h.agents.getRun(notes) as never).FLEET_SNAPSHOT_DIR).toBeTruthy();
    h.finish("a", {});
    await h.tick();
    const cur = h.ledger.latestStageRun("t", "a");
    expect(cur?.stage).toBe("next");
    expect(cur?.run_id).not.toBe(notes);
    expect(runEnv(h.agents.getRun(cur?.run_id ?? "") as never).FLEET_SNAPSHOT_DIR).toBeUndefined();
    expect(JSON.parse(h.agents.getRun(cur?.run_id ?? "")?.write_roots_json ?? "[]")).toEqual([]);
  });

  test("same env and roots: the thread still carries", async () => {
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }] }));
    await h.tick();
    const first = h.run("a");
    h.finish("a", {});
    await h.tick();
    expect(h.run("a")).toBe(first);
    expect(h.continued.length).toBe(1);
  });

  test("a reload that changes writeRoots starts a fresh worker", async () => {
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }] }));
    await h.tick();
    const first = h.run("a");
    h.sched.pipeline = pipeline({ stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }], writeRoots: ["/somewhere"] });
    h.finish("a", {});
    await h.tick();
    expect(h.run("a")).not.toBe(first);
  });
});

describe("#12 capacity poll", () => {
  test("finished() becomes true with polling on a short sustainS", async () => {
    const fetcher = () => new Promise<string>((r) => setTimeout(() => r("vllm:num_requests_waiting 0\n"), 5));
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "a" }], capacity: { metricsUrl: "http://x/metrics", sustainS: 8 } }), undefined, undefined, { fetchMetrics: fetcher });
    await h.sched.tick();
    h.finish("a", {});
    let finished = false;
    for (let i = 0; i < 10 && !finished; i++) {
      h.clock += 2000;
      await h.sched.tick();
      finished = h.sched.finished();
      await Bun.sleep(20); // the daemon's pause() between ticks
    }
    expect(finished).toBe(true);
    await h.sched.drain();
  });

  test("drain still waits for a poll in flight: its callback writes to the ledger", async () => {
    let answer: (s: string) => void = () => {};
    const fetcher = () => new Promise<string>((r) => (answer = r));
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "a" }], capacity: { metricsUrl: "http://x/metrics" } }), undefined, undefined, { fetchMetrics: fetcher });
    await h.sched.tick();
    let drained = false;
    const d = h.sched.drain().then(() => (drained = true));
    await Bun.sleep(5);
    expect(drained).toBe(false);
    answer("vllm:num_requests_waiting 0\n");
    await d;
  });
});

describe("#13 delete guard attribution with integrators", () => {
  function setup() {
    const repo = join(mkdtempSync(join(tmpdir(), "fleet-rev2-")), "r");
    mkdirSync(repo, { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(repo, `f${i}`), "x");
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    Bun.spawnSync(["git", "add", "-A"], { cwd: repo });
    Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "i"], { cwd: repo });
    return { repo };
  }
  async function twoBatches(repo: string) {
    const h = harness(
      pipeline({
        cwd: repo,
        seats: 5,
        maxDeletes: 2,
        stages: [
          { id: "e", prompt: "e" },
          { id: "i", prompt: "i", batch: { min: 1, max: 1, snapshot: true, snapshotDir: `${repo}-snaps` } },
          { id: "qa", prompt: "q", role: "qa" },
        ],
        jobs: [{ id: "a" }, { id: "b" }],
      }),
      undefined,
      undefined,
      { snapshot: fakeOps },
    );
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick();
    const b1 = h.ledger.batches("t").at(0);
    h.agents.updateRun(b1?.run_id ?? "", done);
    await h.tick(); // first job in QA on its snapshot, unfrozen; second batch opens
    const b2 = h.ledger.batches("t").at(-1);
    expect(b2?.id).not.toBe(b1?.id);
    expect(b2?.status).toBe("building");
    return { h, b2, qaJob: (JSON.parse(b1?.job_ids_json ?? "[]") as string[])[0] ?? "" };
  }

  test("a QA run's hold names the integrator running in the same worktree", async () => {
    const { repo } = setup();
    const { h, b2, qaJob } = await twoBatches(repo);
    Bun.spawnSync(["sh", "-c", "rm f0 f1 f2 f3"], { cwd: repo });
    h.finish(qaJob, {});
    await h.tick();
    const j = h.ledger.job("t", qaJob);
    expect(j?.hold_kind).toBe("uncertain");
    expect(j?.hold_reason).toContain(`batch-${b2?.id}`);
    expect(j?.hold_reason).toContain(b2?.run_id ?? "?");
  });

  test("an integrator's hold names the QA run in the same worktree", async () => {
    const { repo } = setup();
    const { h, b2, qaJob } = await twoBatches(repo);
    Bun.spawnSync(["sh", "-c", "rm f0 f1 f2 f3"], { cwd: repo });
    h.agents.updateRun(b2?.run_id ?? "", done);
    await h.sched.tick();
    const other = (JSON.parse(b2?.job_ids_json ?? "[]") as string[])[0] ?? "";
    const reason = h.ledger.job("t", other)?.hold_reason ?? "";
    expect(reason).toContain("deleted-files guard");
    expect(reason).toContain(`${qaJob}/qa`);
    expect(h.ledger.events("t", undefined, 50).some((e) => e.kind === "delete-guard" && JSON.parse(e.data_json).batch === b2?.id)).toBe(true);
  });

  test("an integrator that started after the run ended is not named", async () => {
    const { repo } = setup();
    const { h, b2 } = await twoBatches(repo);
    expect(h.ledger.overlappingIntegrators("t", null, (b2?.opened_at ?? 0) - 10_000, (b2?.opened_at ?? 0) - 5_000)).toEqual([]);
  });
});

describe("#14 dispatched stage runs get closed", () => {
  test("report: seat time of a rejected running job stops with its worker", async () => {
    const h = harness(pipeline({ seats: 1, stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "a" }] }));
    h.ledger.event("t", null, "daemon-up", { pid: 1 }, h.clock);
    await h.tick();
    h.ledger.addAction("t", "reject", "a", null);
    await h.tick();
    h.finish("a", {}); // its run ends right away
    await h.tick();
    h.clock += 3_600_000 * 5;
    await h.tick();
    const r = buildReport(h.ledger, "t", 86_400_000, h.clock);
    expect(h.ledger.latestStageRun("t", "a")?.status).toBe("cancelled");
    expect((r?.seat_ms.impl ?? 0) + (r?.seat_ms.wasted ?? 0)).toBeLessThan(60_000);
  });

  test("a gate that crashes closes the stage run", async () => {
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p", gate: "g" }], jobs: [{ id: "a" }] }), undefined, undefined, {
      runGate: () => Promise.reject(new Error("spawn EMFILE")),
    });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    const j = h.ledger.job("t", "a");
    expect(j?.hold_kind).toBe("uncertain");
    expect(j?.hold_reason).toContain("gate crashed");
    const sr = h.ledger.latestStageRun("t", "a");
    expect(sr?.status).toBe("failed");
    expect(sr?.ended_at).toBe(h.clock);
  });

  test("a crash that lands after root rejected the job is not a hold", async () => {
    let crash: (e: Error) => void = () => {};
    const h = harness(pipeline({ stages: [{ id: "s", prompt: "p", gate: "g" }], jobs: [{ id: "a" }] }), undefined, undefined, {
      runGate: () => new Promise((_r, rej) => (crash = rej)),
    });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    h.ledger.addAction("t", "reject", "a", null);
    await h.sched.tick();
    crash(new Error("boom"));
    await h.sched.drain();
    await h.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
    expect(h.holds).toEqual([]);
  });

  test("report: an old row never closed is capped at the job's end or the next stage run", () => {
    const h = harness(pipeline({ seats: 1, stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }, { id: "b" }] }));
    const t0 = h.clock;
    h.ledger.event("t", null, "daemon-up", { pid: 1 }, t0);
    const HOUR = 3_600_000;
    // a: rejected an hour in, its row left open by the old code.
    h.ledger.addStageRun({ pipeline: "t", job_id: "a", stage: "s", attempt: 0, run_id: "r1", status: "dispatched", started_at: t0 });
    h.ledger.updateJob("t", "a", { status: "failed" }, t0 + HOUR);
    // b: a row left open, then a later stage ran an hour; job still running that one.
    h.ledger.addStageRun({ pipeline: "t", job_id: "b", stage: "s", attempt: 0, run_id: "r2", status: "dispatched", started_at: t0 });
    h.ledger.addStageRun({ pipeline: "t", job_id: "b", stage: "n", attempt: 0, run_id: "r3", status: "dispatched", started_at: t0 + HOUR });
    h.ledger.updateJob("t", "b", { status: "running" }, t0 + HOUR);
    h.clock = t0 + 10 * HOUR;
    const r = buildReport(h.ledger, "t", 86_400_000, h.clock);
    // a: 1 h; b's old row: 1 h; b's live row: 9 h.
    expect(r?.seat_ms.impl).toBe(11 * HOUR);
  });

  test("delete guard: old open rows do not stay in the window forever; a live one does", () => {
    const h = harness(pipeline({ seats: 1, stages: [{ id: "s", prompt: "p" }, { id: "n", prompt: "n" }], jobs: [{ id: "a" }, { id: "b" }, { id: "c" }] }));
    const t0 = h.clock;
    h.ledger.addStageRun({ pipeline: "t", job_id: "a", stage: "s", attempt: 0, run_id: "r1", status: "dispatched", started_at: t0 });
    h.ledger.updateJob("t", "a", { status: "failed" }, t0 + 1);
    h.ledger.addStageRun({ pipeline: "t", job_id: "b", stage: "s", attempt: 0, run_id: "r2", status: "dispatched", started_at: t0 });
    h.ledger.addStageRun({ pipeline: "t", job_id: "b", stage: "n", attempt: 0, run_id: "r3", status: "dispatched", started_at: t0 });
    h.ledger.updateJob("t", "b", { status: "running" }, t0 + 1);
    expect(h.ledger.overlappingStageRuns("t", "z", t0 + 100, t0 + 200).map((r) => r.run_id)).toEqual(["r3"]);
  });
});

describe("#15 stop-now", () => {
  test("a plain stop later in the same tick does not undo --now", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }] }));
    await h.tick();
    h.ledger.addAction("t", "stop-now", null, null, h.clock + 1);
    const plain = h.ledger.addAction("t", "stop", null, null, h.clock + 1);
    await h.sched.tick();
    expect(h.sched.exitNow).toBe(true);
    expect(h.ledger.action(plain)?.result).toContain("exiting now");
  });
});

describe("#16 preflight probes and capacity", () => {
  const stages = [{ id: "build", prompt: "b" }, { id: "qa", prompt: "q", role: "qa" as const, preflight: "probe {{job.id}}" }];

  test("no probe under KV pressure: it starts when there is room", async () => {
    const probed: string[] = [];
    const h = harness(pipeline({ seats: 2, kvBudgetTokens: 20_000, stages, jobs: [{ id: "a" }, { id: "b" }] }), undefined, undefined, {
      runGate: async (cmd) => {
        probed.push(cmd);
        return ok();
      },
    });
    await h.tick();
    h.agents.updateRun(h.run("b"), { last_prompt_tokens: 50_000 });
    h.finish("a", {});
    await h.tick();
    await h.tick();
    expect(probed).toEqual([]);
    h.finish("b", {});
    await h.tick();
    expect(probed.length).toBeGreaterThan(0);
  });

  test("a pass that expires under pressure is not re-probed every TTL", async () => {
    const probed: string[] = [];
    const h = harness(pipeline({ seats: 2, kvBudgetTokens: 20_000, stages, jobs: [{ id: "a" }, { id: "b" }] }), undefined, undefined, {
      runGate: async (cmd) => {
        probed.push(cmd);
        return ok();
      },
    });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick(); // probe starts while there is room...
    h.agents.updateRun(h.run("b"), { last_prompt_tokens: 50_000 }); // ...and then the load arrives
    await h.sched.drain();
    expect(probed).toEqual(["probe a"]);
    for (let i = 0; i < 5; i++) {
      h.clock += 200_000; // past the 120 s TTL each round
      await h.tick();
    }
    expect(probed).toEqual(["probe a"]);
    expect(h.ledger.job("t", "a")?.status).toBe("pending");
  });

  test("no probe while the endpoint cap has no slot; the probe itself is no endpoint worker", async () => {
    let release: (g: GateResult) => void = () => {};
    const probed: string[] = [];
    const h = harness(pipeline({ seats: 3, maxEndpointWorkers: 2, endpoint: "http://m:1", stages, jobs: [{ id: "a" }] }), undefined, undefined, {
      runGate: (cmd) => {
        probed.push(cmd);
        return new Promise((r) => {
          release = r;
        });
      },
    });
    await h.tick();
    h.finish("a", {});
    const db = h.ledger.db;
    const key = resolveEndpoint(h.sched.pipeline.def);
    db.query("INSERT INTO endpoint_workers (endpoint, owner, workers, expires_at, updated_at) VALUES (?, 'other', 2, ?, 0)").run(key, h.clock + 3_600_000);
    await h.sched.tick();
    expect(probed).toEqual([]);
    db.query("DELETE FROM endpoint_workers WHERE owner = 'other'").run();
    await h.sched.tick();
    expect(probed).toEqual(["probe a"]);
    await h.sched.tick(); // heartbeat with the probe in flight
    expect(endpointHolders(db, key, h.clock).filter((x) => x.owner === "fleet:t")).toEqual([]);
    release(ok());
    await h.sched.drain();
  });

  test("a probe in flight does not block the integrator", async () => {
    let release: (g: GateResult) => void = () => {};
    const h = harness(
      pipeline({
        seats: 1,
        stages: [
          { id: "p", prompt: "p", role: "qa", preflight: "probe" },
          { id: "i", prompt: "i", batch: { min: 1 } },
        ],
        jobs: [{ id: "x" }, { id: "y" }],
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
    await h.sched.tick(); // x probes in the only seat
    h.ledger.updateJob("t", "y", { stage_index: 1, status: "pending", ready_at: h.clock });
    await h.sched.tick();
    expect(h.ledger.batches("t").at(-1)?.status).toBe("building");
    release(ok());
    await h.sched.drain();
  });

  test("stop shows the probe it waits for, and the row goes when it settles", async () => {
    let release: (g: GateResult) => void = () => {};
    const h = harness(pipeline({ seats: 2, stages, jobs: [{ id: "a" }] }), undefined, undefined, {
      runGate: () =>
        new Promise((r) => {
          release = r;
        }),
    });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    h.ledger.addAction("t", "stop", null, null, h.clock + 1);
    await h.sched.tick();
    h.clock += 30_000;
    const w = drainWaits(h.ledger, h.agents, "t", h.clock);
    expect(w.map((x) => [x.job, x.stage, x.state, x.elapsed_ms])).toEqual([["a", "qa", "probe", 30_000]]);
    expect(formatWaits(w)).toContain("probe");
    const lines: string[] = [];
    let t = 0;
    await watchDrain("t", { alive: () => t < 1, waits: () => w, print: (l) => lines.push(l), sleep: async (ms) => {
        t += ms;
      }, now: () => t });
    expect(lines[0]).toContain("1 probe(s)");
    expect(lines.join("\n")).not.toContain("no runs left");
    release(ok());
    await h.sched.drain();
    expect(drainWaits(h.ledger, h.agents, "t", h.clock)).toEqual([]);
  });

  test("a new daemon forgets probes the last one left behind", async () => {
    const h = harness(pipeline({ seats: 2, stages, jobs: [{ id: "a" }] }));
    h.ledger.addProbe("t", "a", "qa", h.clock, 60_000);
    expect(drainWaits(h.ledger, h.agents, "t", h.clock).length).toBe(1);
    harness(pipeline({ seats: 2, stages, jobs: [{ id: "a" }] }), h.ledger, h.agents);
    expect(drainWaits(h.ledger, h.agents, "t", h.clock)).toEqual([]);
  });
});

describe("migration", () => {
  test("a connection with a cached SELECT * survives another connection adding columns", () => {
    const path = join(mkdtempSync(join(tmpdir(), "fleet-rev3-")), "l.sqlite");
    const old = new Database(path);
    old.exec("PRAGMA journal_mode=WAL; CREATE TABLE jobs (a TEXT, b TEXT); INSERT INTO jobs VALUES ('1','2');");
    const q = old.query("SELECT * FROM jobs");
    expect(q.all() as unknown[]).toEqual([{ a: "1", b: "2" }]);
    addColumn(new Database(path), "jobs", "c", "TEXT");
    const after = q.all() as Array<{ a: string; b: string }>;
    expect(after[0]?.a).toBe("1");
    expect(after[0]?.b).toBe("2");
  });
});
