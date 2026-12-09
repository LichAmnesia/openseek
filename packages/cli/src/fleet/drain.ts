// `fleet stop` (OPEN-ISSUES F-5): what a stopping daemon is waiting on, and the
// client side that shows it. Workers are detached, so a daemon may always leave
// without them (`--now`); the next `fleet up` adopts them from the ledger.

import { WALL_CAP_FACTOR } from "../agent/deadline.ts";
import { deriveStatus, formatAge } from "../agent/status.ts";
import { type AgentStore, TERMINAL } from "../agent/store.ts";
import type { FleetLedger } from "./ledger.ts";

export interface DrainWait {
  /** Job id, or `batch-<id>` for an integrator. */
  job: string;
  stage: string;
  /** Empty for a probe: no worker was started. */
  run: string;
  /** worker = still running; gate = the worker finished, its gate has not settled yet; probe = a stage preflight. */
  state: "worker" | "gate" | "probe";
  flags: string[];
  elapsed_ms: number;
  /** Run work budget; waiting on the model extends it up to cap_ms. */
  limit_ms: number;
  cap_ms: number;
}

/** Everything a graceful stop still waits for. Empty = the daemon can exit. */
export function drainWaits(ledger: FleetLedger, agents: AgentStore, name: string, now = Date.now()): DrainWait[] {
  const waits: DrainWait[] = [];
  const add = (job: string, stage: string, runId: string, startedAt: number) => {
    const run = agents.getRun(runId);
    const limit = run?.timeout_ms ?? 0;
    waits.push({
      job,
      stage,
      run: runId,
      state: run && !TERMINAL.has(run.status) ? "worker" : "gate",
      flags: run && !TERMINAL.has(run.status) ? deriveStatus(run, now).flags : [],
      elapsed_ms: now - startedAt,
      limit_ms: limit,
      cap_ms: limit * WALL_CAP_FACTOR,
    });
  };
  for (const j of ledger.jobs(name, "running")) {
    const sr = ledger.latestStageRun(name, j.job_id);
    if (sr) add(j.job_id, sr.stage, sr.run_id, sr.started_at);
  }
  const b = ledger.activeBatch(name);
  if (b?.status === "building" && b.run_id) add(`batch-${b.id}`, b.stage, b.run_id, agents.getRun(b.run_id)?.started_at ?? b.opened_at);
  if (b?.status === "building" && !b.run_id) waits.push({ job: `batch-${b.id}`, stage: b.stage, run: "", state: "probe", flags: [], elapsed_ms: now - (b.build_started_at ?? b.opened_at), limit_ms: 0, cap_ms: 0 });
  for (const p of ledger.probes(name)) {
    waits.push({ job: p.job_id, stage: p.stage, run: "", state: "probe", flags: [], elapsed_ms: now - p.started_at, limit_ms: p.timeout_ms, cap_ms: p.timeout_ms });
  }
  return waits;
}

export function formatWaits(waits: DrainWait[]): string {
  return waits
    .map((w) => {
      if (w.state === "probe") return `  ${w.job.padEnd(14)} ${w.stage.padEnd(12)} ${w.state.padEnd(6)} ${formatAge(w.elapsed_ms).padStart(5)} / limit ${formatAge(w.limit_ms)}  no worker`;
      const limit = w.state === "worker" ? ` / limit ${formatAge(w.limit_ms)} (hard cap ${formatAge(w.cap_ms)})` : "";
      return `  ${w.job.padEnd(14)} ${w.stage.padEnd(12)} ${w.state.padEnd(6)} ${formatAge(w.elapsed_ms).padStart(5)}${limit}${w.flags.length ? `  [${w.flags.join(",")}]` : ""}  run ${w.run}`;
    })
    .join("\n");
}

function countWaits(w: DrainWait[]): string {
  const probes = w.filter((x) => x.state === "probe").length;
  const runs = w.length - probes;
  return [runs ? `${runs} run(s)` : "", probes ? `${probes} probe(s)` : ""].filter(Boolean).join(" and ");
}

export interface StopIo {
  /** Is the daemon process still there? */
  alive(): boolean;
  waits(): DrainWait[];
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const REFRESH_MS = 30_000;
/** How long `--now` may take before we say so. Only a tick stuck in a slow step can get near it. */
export const EXIT_NOW_DEADLINE_MS = 5_000;
const POLL_MS = 100;

/** Show what the daemon is waiting on until it exits, refreshing every 30 s. Resolves when it is gone. */
export async function watchDrain(name: string, io: StopIo, refreshMs = REFRESH_MS): Promise<void> {
  const show = () => {
    const w = io.waits();
    if (w.length) io.print(`fleet ${name} draining, waiting on ${countWaits(w)}:\n${formatWaits(w)}`);
    else io.print(`fleet ${name} draining, no runs left to wait on`);
  };
  show();
  io.print("(Ctrl-C only stops watching; the daemon keeps draining. `fleet stop --now` exits without waiting.)");
  let last = io.now();
  while (io.alive()) {
    if (io.now() - last >= refreshMs) {
      show();
      last = io.now();
    }
    await io.sleep(POLL_MS);
  }
  io.print(`fleet ${name} stopped`);
}

/** Wait for a daemon told to exit at once; returns false when it missed the deadline. */
export async function watchExitNow(name: string, io: StopIo, deadlineMs = EXIT_NOW_DEADLINE_MS): Promise<boolean> {
  const t0 = io.now();
  while (io.alive()) {
    if (io.now() - t0 >= deadlineMs) {
      io.print(`fleet ${name}: daemon has not exited after ${formatAge(deadlineMs)}; it exits as soon as it finishes its current tick`);
      return false;
    }
    await io.sleep(POLL_MS);
  }
  const left = io.waits().filter((w) => w.state !== "probe"); // Killed with the daemon: nothing to adopt.
  io.print(`fleet ${name} daemon exited in ${((io.now() - t0) / 1000).toFixed(1)}s, ${left.length} run(s) left running; the next \`fleet up\` adopts them${left.length ? `:\n${formatWaits(left)}` : ""}`);
  return true;
}
