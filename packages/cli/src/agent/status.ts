// Derived run status (AGENT-RUNTIME.md C12). `stalled` is never stored: it is
// computed from last_event_at so a crashed worker can't leave a stale flag.

import type { RunRow, RunStatus } from "./store.ts";

export const STALL_MS = 5 * 60 * 1000;
export const STALL_TOOL_MS = 30 * 60 * 1000;

export interface DerivedStatus {
  status: RunStatus;
  flags: string[];
  /** Milliseconds since the last recorded event (or creation). */
  idleMs: number;
  /** Worker pid recorded but the process is gone while status is non-terminal. */
  orphaned: boolean;
}

export function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function deriveStatus(
  row: RunRow,
  now = Date.now(),
  alive: (pid: number | null) => boolean = pidAlive,
): DerivedStatus {
  const flags = row.flags ? row.flags.split(",").filter(Boolean) : [];
  const idleMs = now - (row.last_event_at ?? row.created_at);
  let orphaned = false;
  if (row.status === "queued" && row.pid && !alive(row.pid)) {
    orphaned = true;
    flags.push("orphaned");
  } else if (row.status === "running") {
    if (row.pid && !alive(row.pid)) {
      orphaned = true;
      flags.push("orphaned");
    } else {
      const limit = row.active_tool ? STALL_TOOL_MS : STALL_MS;
      if (idleMs > limit && !flags.includes("retrying")) flags.push("stalled");
    }
  }
  return { status: row.status, flags, idleMs, orphaned };
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${(m / 60).toFixed(1)}h`;
}
