import { describe, expect, test } from "bun:test";
import { runEnv } from "../src/agent/store.ts";
import type { BrowserLauncher } from "../src/fleet/browser.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { type PipelineDef, freshContext, validatePipeline } from "../src/fleet/pipeline.ts";
import { harness, pipeline } from "./fleet-harness.ts";

function broker(over: Partial<BrowserLauncher> = {}, start = 100) {
  let n = start;
  const spawned: number[] = [];
  const stopped: Array<{ pid: number; dir: string }> = [];
  const b: BrowserLauncher = {
    spawn() {
      n += 1;
      spawned.push(n);
      // process.pid: alive, so prepare() trusts the row like a live Chrome.
      return { pid: process.pid, userDataDir: `/tmp/fake-${n}`, ready: Promise.resolve(`ws://127.0.0.1:${n}/devtools/browser/x`) };
    },
    async stop(pid, dir) {
      stopped.push({ pid, dir });
    },
    ...over,
  };
  return { b, spawned, stopped };
}

const qaBrowser = (over: Partial<PipelineDef> = {}) =>
  pipeline({
    stages: [
      { id: "build", prompt: "build {{job.id}}" },
      { id: "qa", prompt: "check {{job.id}}", role: "qa", repair: "build", browser: true, gate: "qa-gate", retries: 1 },
    ],
    jobs: [{ id: "a" }],
    seats: 2,
    ...over,
  });

const toQa = async (h: ReturnType<typeof harness>) => {
  await h.tick();
  h.finish("a", {});
  await h.tick(); // advance; Chrome comes up
  await h.tick(); // launch
};

describe("browser broker", () => {
  test("a browser stage gets its own Chrome over env; the worker stays sandboxed; Chrome goes when the run ends", async () => {
    const { b, spawned, stopped } = broker();
    const h = harness(qaBrowser(), undefined, undefined, { browser: b });
    await h.tick();
    expect(spawned).toEqual([]); // not for the build stage
    h.finish("a", {});
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("running");
    expect(spawned).toHaveLength(1);
    const run = h.agents.getRun(h.run("a"));
    const env = runEnv(run as never);
    expect(env.FLEET_CDP_URL).toBe("ws://127.0.0.1:101/devtools/browser/x");
    expect(env.FLEET_CHROME_PID).toBe(String(process.pid));
    expect(JSON.parse(run?.policy_json ?? "{}").sandbox).toBeUndefined();
    expect(h.ledger.browsers("t")[0]?.run_id).toBe(run?.id ?? "");
    expect(stopped).toEqual([]); // still in use
    h.gateResults.push({ ok: true, code: 0, output: "", timedOut: false });
    h.finish("a", {});
    await h.tick();
    await h.sched.drain();
    expect(stopped).toEqual([{ pid: process.pid, dir: "/tmp/fake-101" }]);
    expect(h.ledger.browsers("t")).toEqual([]);
    const kinds = h.ledger.events("t", "a", 30).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["browser-up", "browser-down"]));
  });

  test("the seat is held while Chrome starts: a later job cannot slip in ahead", async () => {
    let release: (u: string) => void = () => {};
    const { b } = broker({
      spawn: () => ({ pid: process.pid, userDataDir: "/tmp/slow", ready: new Promise((r) => (release = r)) }),
    });
    const h = harness(qaBrowser({ seats: 1, jobs: [{ id: "a" }, { id: "z" }] }), undefined, undefined, { browser: b });
    await h.tick(); // a build (seat full)
    h.finish("a", {});
    await h.sched.tick(); // a → qa pending, Chrome starting
    await h.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("pending");
    expect(h.ledger.job("t", "z")?.status).toBe("pending"); // z did not take the seat
    release("ws://x");
    await h.sched.drain();
    await h.sched.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("running");
  });

  test("each retry of the stage gets a new Chrome and the old one is reaped", async () => {
    const { b, spawned, stopped } = broker();
    const h = harness(qaBrowser(), undefined, undefined, { browser: b });
    await toQa(h);
    h.gateResults.push({ ok: false, code: 1, output: "no evidence", timedOut: false });
    h.finish("a", {});
    await h.tick();
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("running");
    expect(spawned).toHaveLength(2);
    expect(stopped.map((s) => s.dir)).toEqual(["/tmp/fake-101"]);
    expect(runEnv(h.agents.getRun(h.run("a")) as never).FLEET_CDP_URL).toContain(":102/");
  });

  test("restart: a Chrome whose run ended is reaped, one whose run lives is left alone and not duplicated", async () => {
    const ledger = new FleetLedger(":memory:");
    const first = broker();
    const h = harness(qaBrowser({ jobs: [{ id: "a" }, { id: "b" }] }), ledger, undefined, { browser: first.b });
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick();
    await h.tick();
    await h.tick();
    expect(ledger.browsers("t")).toHaveLength(2);
    const runA = h.run("a");
    // The daemon dies; run a ends while nobody is watching.
    h.agents.updateRun(runA, { status: "failed", error: "worker died" });

    const second = broker({}, 200);
    const h2 = harness(qaBrowser({ jobs: [{ id: "a" }, { id: "b" }] }), ledger, h.agents, { browser: second.b });
    await h2.tick();
    await h2.sched.drain();
    expect(second.stopped.map((s) => s.dir)).toEqual(["/tmp/fake-101"]); // a's, from the ledger row
    expect(ledger.browsers("t").filter((r) => r.run_id === h.run("b")).map((r) => r.user_data_dir)).toEqual(["/tmp/fake-102"]); // b's kept
    expect(second.spawned).toEqual([201]); // only a's retry; b is not given a second Chrome
  });

  test("restart while Chrome was starting: the unready row is replaced, not trusted", async () => {
    const ledger = new FleetLedger(":memory:");
    const hung = broker({ spawn: () => ({ pid: process.pid, userDataDir: "/tmp/hung", ready: new Promise(() => {}) }) });
    const h = harness(qaBrowser(), ledger, undefined, { browser: hung.b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.tick();
    expect(ledger.browsers("t")[0]?.cdp_url).toBeNull();

    const second = broker({}, 200);
    const h2 = harness(qaBrowser(), ledger, h.agents, { browser: second.b });
    await h2.tick();
    await h2.sched.drain();
    await h2.tick();
    await h2.tick();
    expect(second.stopped.map((s) => s.dir)).toEqual(["/tmp/hung"]);
    expect(h2.ledger.job("t", "a")?.status).toBe("running");
    expect(runEnv(h.agents.getRun(h.run("a")) as never).FLEET_CDP_URL).toContain(":201/");
  });

  test("Chrome that will not start holds the job with the reason and spends no worker", async () => {
    const { b, stopped } = broker({
      spawn: () => ({ pid: 0, userDataDir: "", ready: Promise.reject(new Error("Chrome not found: set FLEET_CHROME")) }),
    });
    const h = harness(qaBrowser(), undefined, undefined, { browser: b });
    await h.tick();
    const before = h.launched.length;
    h.finish("a", {});
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    expect(h.ledger.job("t", "a")?.hold_reason).toContain("Chrome not found");
    expect(h.launched.length).toBe(before);
    expect(stopped).toEqual([{ pid: 0, dir: "" }]);
    expect(h.ledger.browsers("t")).toEqual([]);
  });

  test("a job that moves on before launch does not keep a Chrome", async () => {
    const { b, stopped } = broker();
    const h = harness(qaBrowser(), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.tick(); // Chrome up, job launched on the next dispatch
    const row = h.ledger.browsers("t")[0];
    expect(row).toBeDefined();
    h.ledger.updateJob("t", "a", { status: "held", hold_kind: "blocked" });
    h.ledger.updateBrowser(row?.id ?? 0, { run_id: null });
    await h.tick();
    await h.sched.drain();
    expect(stopped.map((s) => s.dir)).toEqual(["/tmp/fake-101"]);
    expect(h.ledger.browsers("t")).toEqual([]);
  });

  test("stopping releases a Chrome still waiting for its launch, so it cannot outlive the daemon", async () => {
    const { b, stopped } = broker();
    const h = harness(qaBrowser(), undefined, undefined, { browser: b });
    await h.tick();
    h.finish("a", {});
    await h.sched.tick();
    await h.sched.drain();
    expect(h.ledger.browsers("t").map((r) => r.run_id)).toEqual([null]); // ready, not launched yet
    h.ledger.addAction("t", "stop", null, null);
    await h.sched.tick();
    await h.sched.drain();
    expect(stopped.map((s) => s.dir)).toEqual(["/tmp/fake-101"]);
    expect(h.ledger.browsers("t")).toEqual([]);
    expect(h.ledger.job("t", "a")?.status).toBe("pending");
  });

  test("no broker in this daemon: hold rather than run a stage that cannot work", async () => {
    const h = harness(qaBrowser());
    await h.tick();
    h.finish("a", {});
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("held");
  });

  test("validation: browser implies a fresh worker and stays off batch stages", () => {
    const base = { name: "x", cwd: "/r", jobs: [] };
    expect(() => validatePipeline({ ...base, stages: [{ id: "b", prompt: "p", batch: {}, browser: true }] }, "/")).toThrow(/not allowed on batch/);
    expect(() => validatePipeline({ ...base, stages: [{ id: "b", prompt: "p", browser: "yes" }] }, "/")).toThrow(/must be a boolean/);
    expect(freshContext({ id: "s", prompt: "p", browser: true })).toBe(true);
  });
});
