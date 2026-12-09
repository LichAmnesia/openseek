import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidAlive } from "../src/agent/status.ts";
import { AgentStore } from "../src/agent/store.ts";
import { act } from "../src/fleet/api.ts";
import { type DrainWait, drainWaits, formatWaits, type StopIo, watchDrain, watchExitNow } from "../src/fleet/drain.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { runFleetCli } from "../src/fleet-cli.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const FIXTURE = join(import.meta.dir, "fleet-daemon-fixture.ts");

describe("drain view", () => {
  test("lists running jobs and the building integrator with elapsed, limit and the 3× cap", async () => {
    const h: Harness = harness(pipeline({ seats: 3, jobs: [{ id: "a" }, { id: "b" }], stages: [{ id: "build", prompt: "b", timeoutMin: 30, gate: "g" }] }));
    await h.tick();
    h.clock += 12 * 60_000;
    let w = drainWaits(h.ledger, h.agents, "t", h.clock);
    expect(w.map((x) => [x.job, x.stage, x.state, x.elapsed_ms, x.limit_ms, x.cap_ms])).toEqual([
      ["a", "build", "worker", 12 * 60_000, 30 * 60_000, 90 * 60_000],
      ["b", "build", "worker", 12 * 60_000, 30 * 60_000, 90 * 60_000],
    ]);
    const text = formatWaits(w);
    expect(text).toContain("12m / limit 30m (hard cap");
    expect(text).toContain("1.5h");
    // Worker done, gate not settled yet: still waiting, and no worker limit to show.
    h.finish("a", {});
    w = drainWaits(h.ledger, h.agents, "t", h.clock);
    expect(w.find((x) => x.job === "a")?.state).toBe("gate");
    expect(formatWaits(w.filter((x) => x.job === "a"))).not.toContain("limit");

    const bh = harness(pipeline({ seats: 2, jobs: [{ id: "a" }], stages: [{ id: "I", prompt: "i", batch: { min: 1 } }] }));
    await bh.tick();
    expect(drainWaits(bh.ledger, bh.agents, "t", bh.clock).map((x) => x.job)).toEqual([`batch-${bh.ledger.activeBatch("t")?.id}`]);
  });

  /** Fake clock: sleep advances it; the daemon goes away at `exitAt`. */
  function fakeIo(exitAt: number, waits: DrainWait[] = []) {
    const lines: string[] = [];
    const io: StopIo & { t: number } = {
      t: 0,
      alive: () => io.t < exitAt,
      waits: () => waits,
      print: (l) => lines.push(l),
      sleep: async (ms) => {
        io.t += ms;
      },
      now: () => io.t,
    };
    return { io, lines };
  }
  const wait: DrainWait = { job: "RT-1", stage: "spec", run: "r1", state: "worker", flags: [], elapsed_ms: 60_000, limit_ms: 1_800_000, cap_ms: 5_400_000 };

  test("watchDrain prints what it waits on at once, refreshes every 30 s, and reports the stop", async () => {
    const { io, lines } = fakeIo(65_000, [wait]);
    await watchDrain("t", io);
    const shown = lines.filter((l) => l.includes("waiting on 1 run(s)"));
    expect(shown.length).toBe(3); // 0 s, 30 s, 60 s
    expect(shown[0]).toContain("RT-1");
    expect(shown[0]).toContain("spec");
    expect(lines.at(-1)).toBe("fleet t stopped");
  });

  test("watchExitNow reports what stayed running; a daemon that does not leave is reported, not waited for", async () => {
    const quick = fakeIo(400, [wait]);
    expect(await watchExitNow("t", quick.io)).toBe(true);
    expect(quick.lines.at(-1)).toContain("1 run(s) left running");
    expect(quick.lines.at(-1)).toContain("RT-1");
    const stuck = fakeIo(1_000_000);
    expect(await watchExitNow("t", stuck.io)).toBe(false);
    expect(stuck.lines.at(-1)).toContain("has not exited");
  });
});

describe("stop actions", () => {
  test("stop-now: stops dispatching at once and sets exitNow; plain stop does not", async () => {
    const h = harness(pipeline({ seats: 1 }));
    await h.tick();
    h.ledger.addAction("t", "stop-now", null, null);
    h.finish("a", {});
    await h.sched.tick();
    expect(h.sched.exitNow).toBe(true);
    expect(h.gates).toEqual([]); // nothing harvested on the way out; the next daemon does it
    expect(h.ledger.job("t", "a")?.status).toBe("running");
    const plain = harness(pipeline({ seats: 1 }));
    plain.ledger.addAction("t", "stop", null, null);
    await plain.tick();
    expect(plain.sched.stopRequested).toBe(true);
    expect(plain.sched.exitNow).toBe(false);
    expect(plain.launched.length).toBe(0);
  });

  test("a stop queued before this daemon started is ignored", async () => {
    const h = harness(pipeline({ seats: 1 }));
    h.ledger.addAction("t", "stop-now", null, null, h.clock - 1000);
    h.ledger.addAction("t", "stop", null, null, h.clock - 1000);
    await h.tick();
    expect(h.sched.stopRequested).toBe(false);
    expect(h.sched.exitNow).toBe(false);
    expect(h.launched.length).toBe(1);
  });
});

describe("fleet stop end to end", () => {
  const saved = { fleet: process.env.OPENSEEK_FLEET_DB, agent: process.env.OPENSEEK_AGENT_DB };
  const logged: string[] = [];
  const realLog = console.log;
  const open: Array<{ kill(): void }> = [];
  afterEach(() => {
    process.env.OPENSEEK_FLEET_DB = saved.fleet;
    process.env.OPENSEEK_AGENT_DB = saved.agent;
    if (saved.fleet === undefined) delete process.env.OPENSEEK_FLEET_DB;
    if (saved.agent === undefined) delete process.env.OPENSEEK_AGENT_DB;
    console.log = realLog;
    logged.length = 0;
    for (const p of open.splice(0)) p.kill();
  });

  function setup(gate = "true") {
    const dir = mkdtempSync(join(tmpdir(), "fleet-stop-"));
    const file = join(dir, "p.json");
    writeFileSync(
      file,
      JSON.stringify({
        name: "it",
        cwd: dir,
        seats: 2,
        stages: [{ id: "build", prompt: "b", gate }, { id: "ship", prompt: "s" }],
        jobs: [{ id: "a" }, { id: "b" }, { id: "c" }],
      }),
    );
    const fleetDb = join(dir, "fleet.sqlite");
    const agentDb = join(dir, "agent.sqlite");
    const release = join(dir, "release");
    process.env.OPENSEEK_FLEET_DB = fleetDb;
    process.env.OPENSEEK_AGENT_DB = agentDb;
    console.log = (...a: unknown[]) => void logged.push(a.join(" "));
    const daemon = () => {
      const p = Bun.spawn([process.execPath, FIXTURE, "daemon", file, fleetDb, agentDb, release], { stdout: "ignore", stderr: "inherit" });
      open.push(p);
      return p;
    };
    return { dir, fleetDb, agentDb, release, daemon, ledger: new FleetLedger(fleetDb), agents: new AgentStore(agentDb) };
  }

  async function until(cond: () => boolean, ms = 15_000): Promise<void> {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("timed out waiting");
      await Bun.sleep(25);
    }
  }

  test("--now: exits within 2 s with workers alive; the next up adopts them, 0 lost, 0 duplicated", async () => {
    const { release, daemon, ledger, agents } = setup();
    const d1 = daemon();
    await until(() => ledger.jobs("it", "running").length === 2 && ledger.jobs("it", "running").every((j) => Boolean(agents.getRun(ledger.latestStageRun("it", j.job_id)?.run_id ?? "")?.pid)));
    const runs = () => ledger.jobs("it").flatMap((j) => ledger.stageRuns("it", j.job_id).map((r) => r.run_id));
    const before = runs();
    const pids = before.map((r) => agents.getRun(r)?.pid ?? 0);

    const t0 = Date.now();
    expect(await runFleetCli(["stop", "it", "--now"])).toBe(0);
    await d1.exited;
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(ledger.daemon("it")?.pid).toBe(0);
    for (const pid of pids) expect(pidAlive(pid)).toBe(true);
    expect(logged.join("\n")).toContain("2 run(s) left running");
    expect(ledger.jobs("it", "running").length).toBe(2);

    // Adopted, not restarted: while they still run, the new daemon starts nothing.
    const d2 = daemon();
    await until(() => (ledger.daemon("it")?.pid ?? 0) > 0);
    await Bun.sleep(400);
    expect(runs()).toEqual(before);
    expect(ledger.jobs("it", "running").length).toBe(2);

    writeFileSync(release, "");
    await d2.exited; // leaves by itself once every job is finished
    expect(ledger.jobs("it").map((j) => j.status)).toEqual(["done", "done", "done"]);
    for (const id of ["a", "b", "c"]) {
      expect(ledger.stageRuns("it", id).map((r) => `${r.stage}:${r.status}`)).toEqual(["build:passed", "ship:passed"]);
    }
    const kinds = ledger.events("it", undefined, 500).map((e) => e.kind);
    expect(kinds.filter((k) => k === "daemon-up").length).toBe(2);
    expect(kinds.filter((k) => k === "dispatch").length).toBe(6);
    ledger.close();
    agents.close();
  }, 30_000);

  test("--now during a gate: the daemon does not wait for it, kills it, and the next up runs it again", async () => {
    const { dir, release, daemon, ledger, agents } = setup('[ -f gate-ok ] || { echo $$ > gate-$FLEET_JOB.pid; sleep 30; }');
    writeFileSync(release, ""); // workers finish at once; jobs sit in their gates
    const d1 = daemon();
    const pidFile = join(dir, "gate-a.pid");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pidAlive(pid)).toBe(true);
    const t0 = Date.now();
    expect(await runFleetCli(["stop", "it", "--now"])).toBe(0);
    await d1.exited;
    expect(Date.now() - t0).toBeLessThan(2000);
    await until(() => !pidAlive(pid), 3000);
    expect(ledger.job("it", "a")?.status).toBe("running");
    writeFileSync(join(dir, "gate-ok"), "");
    const d2 = daemon();
    await d2.exited;
    expect(ledger.jobs("it").map((j) => j.status)).toEqual(["done", "done", "done"]);
    expect(ledger.stageRuns("it", "a").map((r) => `${r.stage}:${r.status}`)).toEqual(["build:passed", "ship:passed"]);
    ledger.close();
    agents.close();
  }, 30_000);

  test("plain stop waits for the workers to finish, then a later up carries on", async () => {
    const { release, daemon, ledger, agents } = setup();
    const d1 = daemon();
    await until(() => ledger.jobs("it", "running").length === 2);
    let stopped = false;
    const cli = runFleetCli(["stop", "it"]).then((code) => {
      stopped = true;
      return code;
    });
    await Bun.sleep(400);
    expect(stopped).toBe(false); // workers still going
    expect(logged.join("\n")).toContain("waiting on 2 run(s)");
    writeFileSync(release, "");
    expect(await cli).toBe(0);
    await d1.exited;
    expect(logged.at(-1)).toBe("fleet it stopped");
    expect(ledger.jobs("it", "running").length).toBe(0);
    expect(ledger.jobs("it").filter((j) => j.stage_index === 1 && j.status === "pending").length).toBe(2); // advanced, not dispatched
    const d2 = daemon();
    await d2.exited;
    expect(ledger.jobs("it").map((j) => j.status)).toEqual(["done", "done", "done"]);
    ledger.close();
    agents.close();
  }, 30_000);

  test("stop with no daemon running queues nothing, so it cannot kill the next one", async () => {
    const { ledger, agents } = setup();
    ledger.upsertDaemon({ pipeline: "it", pid: 0, started_at: 1, heartbeat_at: 1, paused: 0, pause_reason: null, pipeline_path: "/x", pipeline_rev: "r", seats: 1 });
    expect(await runFleetCli(["stop", "it", "--now"])).toBe(0);
    expect(ledger.pendingActions("it")).toEqual([]);
    expect(logged.join("\n")).toContain("no daemon running");
    ledger.close();
    agents.close();
  });

  test("a pause only root may lift survives the restart; provider_outage does not", async () => {
    const { release, daemon, ledger, agents } = setup();
    writeFileSync(release, "");
    ledger.upsertDaemon({ pipeline: "it", pid: 0, started_at: 1, heartbeat_at: 1, paused: 1, pause_reason: "env_failed:qa", pipeline_path: "/x", pipeline_rev: "r", seats: 1 });
    const d = daemon();
    await until(() => (ledger.daemon("it")?.pid ?? 0) > 0);
    await Bun.sleep(300);
    expect(ledger.daemon("it")?.pause_reason).toBe("env_failed:qa");
    expect(ledger.jobs("it", "running").length).toBe(0);
    const r = await act(ledger, "it", { op: "unpause", waitMs: 5000 });
    expect(r.ok && r.result).toBe("unpaused");
    await d.exited;
    expect(ledger.jobs("it").map((j) => j.status)).toEqual(["done", "done", "done"]);
    // provider_outage re-evaluates itself: the next daemon just runs.
    ledger.upsertDaemon({ pipeline: "it", pid: 0, started_at: 1, heartbeat_at: 1, paused: 1, pause_reason: "provider_outage", pipeline_path: "/x", pipeline_rev: "r", seats: 1 });
    await daemon().exited;
    expect(ledger.daemon("it")?.paused).toBe(0);
    ledger.close();
    agents.close();
  }, 30_000);
});
