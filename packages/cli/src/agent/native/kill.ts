// Killing a native agent from OUTSIDE its worker (the worker was SIGKILLed or died): Fleet's stalled-worker kill and
// the orphan reaper. Synchronous, because those callers are.

import type { AgentStore, RunRow } from "../store.ts";
import { alive, descendants, groupMembers, procStart, psTable } from "./proc.ts";

/**
 * SIGKILL the agent process tree the run's CURRENT worker started (its `native-proc` events), and say whether
 * nothing of it is left. Safety against pid reuse:
 * - records the worker already settled (`native-proc-done`: it killed the tree itself) are skipped;
 * - a record without a start time is never acted on (reported as not clean: nobody can vouch for it);
 * - the leader and its descendants only while the leader still has the recorded start time;
 * - group members (children re-parented after the leader died) only if they started no earlier than the leader
 *   and the leader's pid is not now someone else's.
 * Start times come from one C-locale `ps` snapshot as epoch seconds, so the caller's locale does not matter.
 */
export function killNativeAgent(store: AgentStore, row: Pick<RunRow, "id" | "pid">): boolean {
  try {
    return killNativeAgentUnsafe(store, row);
  } catch {
    return false; // no process table: nothing can be vouched for
  }
}

function killNativeAgentUnsafe(store: AgentStore, row: Pick<RunRow, "id" | "pid">): boolean {
  const records: { pid: number; worker?: number; start: number | null }[] = [];
  const settled = new Set<number>();
  for (const ev of store.events(row.id, 0, 100000)) {
    if (ev.kind !== "native-proc" && ev.kind !== "native-proc-done") continue;
    let d: { pid?: number; worker?: number; start?: number | string | null };
    try {
      d = JSON.parse(ev.data_json) as typeof d;
    } catch {
      continue;
    }
    const pid = Number(d.pid);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    if (ev.kind === "native-proc-done") {
      settled.add(pid);
      continue;
    }
    settled.delete(pid);
    const start =
      typeof d.start === "number"
        ? d.start
        : typeof d.start === "string"
          ? Date.parse(d.start) / 1000
          : NaN;
    records.push({
      pid,
      ...(d.worker !== undefined ? { worker: d.worker } : {}),
      start: Number.isFinite(start) ? start : null,
    });
  }
  // The current worker's records; with no worker pid on the row, the last worker that recorded one.
  const worker = row.pid ?? records.at(-1)?.worker;
  let clean = true;
  for (const rec of records) {
    if (rec.worker !== worker || settled.has(rec.pid)) continue;
    if (rec.start === null) {
      clean = false;
      continue;
    }
    const leaderStart = rec.start;
    const targets = (): number[] => {
      const t = psTable();
      const now = procStart(rec.pid, t);
      if (now !== null && now !== leaderStart) return []; // the pid belongs to an unrelated process now
      const out = now !== null ? [rec.pid, ...descendants(rec.pid, t)] : [];
      for (const m of groupMembers(rec.pid, t)) {
        const st = procStart(m, t);
        if (st !== null && st >= leaderStart) out.push(m);
      }
      return [...new Set(out)].filter((p) => alive(p, t));
    };
    for (let i = 0; i < 10; i++) {
      const left = targets();
      if (!left.length) break;
      for (const p of left) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // gone
        }
      }
      Bun.sleepSync(100);
    }
    if (targets().length) clean = false;
  }
  return clean;
}

/** A run whose native agent survived its worker: hold it (blocked) so no second agent enters the cwd. */
export function holdSurvivor(store: AgentStore, id: string, why: string): void {
  const summary = `${why}; its agent process could not be killed (or could not be identified safely) and may still be changing files: stop it, then retry the job.`;
  store.updateRun(id, {
    status: "completed",
    outcome: "partial",
    ended_at: Date.now(),
    active_tool: null,
    error: why,
    result_json: JSON.stringify({ status: "blocked", summary, submitted: true, agentAlive: true }),
  });
  store.appendEvent(id, "result", { status: "completed", outcome: "partial", error: why });
}

/** Make sure a native run's agent is gone before the run is closed or continued; holds the run if not. */
export function settleNativeAgent(
  store: AgentStore,
  row: Pick<RunRow, "id" | "pid">,
  why: string,
): boolean {
  if (killNativeAgent(store, row)) return true;
  holdSurvivor(store, row.id, why);
  return false;
}
