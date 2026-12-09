// A real daemon process with fake workers, for fleet-stop.test.ts. Workers are
// detached processes that wait for a release file, then record their result in
// the agent store, which is all a real worker does from the daemon's view.
//   bun fleet-daemon-fixture.ts daemon <pipeline.json> <fleet.sqlite> <agent.sqlite> <release>
//   bun fleet-daemon-fixture.ts worker <agent.sqlite> <runId> <release>

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { AgentStore } from "../src/agent/store.ts";
import { runDaemon } from "../src/fleet/daemon.ts";
import { runGate } from "../src/fleet/gate.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { loadPipeline } from "../src/fleet/pipeline.ts";
import { Scheduler } from "../src/fleet/scheduler.ts";

const [mode, ...args] = process.argv.slice(2);

if (mode === "worker") {
  const [agentDb, runId, release] = args as [string, string, string];
  const giveUp = Date.now() + 60_000; // A failed test never writes the release file: don't outlive it.
  while (!existsSync(release) && Date.now() < giveUp) await Bun.sleep(50);
  const agents = new AgentStore(agentDb);
  agents.updateRun(runId, { status: "completed", ended_at: Date.now(), result_json: JSON.stringify({ status: "done", summary: "fake" }) });
  agents.close();
  process.exit(0);
}

const [file, fleetDb, agentDb, release] = args as [string, string, string, string];
const loaded = await loadPipeline(file);
const ledger = new FleetLedger(fleetDb);
const agents = new AgentStore(agentDb);
const startWorker = (id: string) => {
  const child = spawn(process.execPath, [import.meta.path, "worker", agentDb, id, release], { detached: true, stdio: "ignore" });
  child.unref();
  agents.updateRun(id, { status: "running", pid: child.pid ?? null });
};
const sched = new Scheduler(loaded, {
  ledger,
  runGate,
  launcher: {
    agents,
    newRun(input) {
      const row = agents.createRun(input);
      startWorker(row.id);
      return row.id;
    },
    continueRun(id) {
      agents.updateRun(id, { status: "running", result_json: null, ended_at: null });
      startWorker(id);
    },
    cancel(id) {
      agents.updateRun(id, { status: "cancelled", ended_at: Date.now() });
    },
    reap(row) {
      agents.updateRun(row.id, { status: "failed", error: "other: worker vanished" });
      return agents.getRun(row.id) ?? row;
    },
    killStalled: (row) => row,
  },
});
await runDaemon({ ledger, agents, sched, added: sched.seed(), tickMs: 100, log: () => {} });
process.exit(0);
