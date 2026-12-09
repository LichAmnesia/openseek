// The daemon loop behind `fleet up`: tick, heartbeat, exit conditions. Its
// state is all in the ledger and agent store, so leaving at any point is safe.

import type { AgentStore } from "../agent/store.ts";
import { drainWaits } from "./drain.ts";
import { killActiveGates } from "./gate.ts";
import type { FleetLedger } from "./ledger.ts";
import type { Scheduler } from "./scheduler.ts";

export interface DaemonOpts {
  ledger: FleetLedger;
  agents: AgentStore;
  sched: Scheduler;
  /** Jobs seeded on this start, for the log. */
  added: number;
  tickMs?: number;
  log?: (line: string) => void;
}

export async function runDaemon(o: DaemonOpts): Promise<void> {
  const { ledger, agents, sched, added } = o;
  const log = o.log ?? console.log;
  const tickMs = o.tickMs ?? 2000;
  const name = sched.pipeline.def.name;
  // A pause only root may lift survives the restart. provider_outage re-evaluates itself.
  const prev = ledger.daemon(name);
  if (prev?.paused && prev.pause_reason && prev.pause_reason !== "provider_outage") sched.restorePause(prev.pause_reason);
  const now = Date.now();
  ledger.upsertDaemon({
    pipeline: name,
    pid: process.pid,
    started_at: now,
    heartbeat_at: now,
    paused: sched.paused ? 1 : 0,
    pause_reason: sched.pauseReason,
    pipeline_path: sched.pipeline.path,
    pipeline_rev: sched.pipeline.rev,
    seats: sched.pipeline.def.seats ?? 3,
  });
  ledger.event(name, null, "daemon-up", { pid: process.pid, rev: sched.pipeline.rev, added });
  log(`[fleet ${name}] up pid=${process.pid} rev=${sched.pipeline.rev} jobs+${added} seats=${sched.pipeline.def.seats}`);

  let stop = false;
  let poked = false;
  let wake: (() => void) | null = null;
  const poke = () => {
    poked = true;
    wake?.();
  };
  const onSig = () => {
    stop = true;
    poke();
  };
  process.on("SIGTERM", onSig);
  process.on("SIGINT", onSig);
  process.on("SIGUSR2", poke); // `fleet stop --now`: read the actions now rather than on the next tick.
  const pause = () =>
    new Promise<void>((resolve) => {
      if (poked) {
        poked = false;
        resolve();
        return;
      }
      const t = setTimeout(resolve, tickMs);
      wake = () => {
        clearTimeout(t);
        poked = false;
        resolve();
      };
    });
  try {
    while (!stop) {
      await sched.tick();
      ledger.updateDaemon(name, {
        heartbeat_at: Date.now(),
        paused: sched.paused ? 1 : 0,
        pause_reason: sched.pauseReason,
        pipeline_rev: sched.pipeline.rev,
        seats: sched.pipeline.def.seats ?? 3,
        capacity_json: JSON.stringify(sched.capacityStatus()),
      });
      if (sched.exitNow) break;
      if (sched.finished()) {
        log(`[fleet ${name}] all jobs finished`);
        break;
      }
      if (sched.stopRequested && drainWaits(ledger, agents, name).length === 0) break;
      await pause();
    }
    // Leaving at once: a gate in flight is killed and runs again after adoption.
    if (sched.exitNow) killActiveGates();
    else {
      sched.stopRequested = true; // Also on SIGTERM: a Chrome still waiting for a launch goes with us.
      await sched.drain();
    }
  } finally {
    process.off("SIGTERM", onSig);
    process.off("SIGINT", onSig);
    process.off("SIGUSR2", poke);
    ledger.clearProbes(name);
    ledger.event(name, null, "daemon-down", { pid: process.pid, ...(sched.exitNow ? { now: true } : {}) });
    ledger.updateDaemon(name, { pid: 0 });
  }
}
