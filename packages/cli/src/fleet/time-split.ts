// Where a stage's wall time went (`fleet report`): the worker's events give tool time and the wait for each
// model request's first output; the rest is the model generating, plus the worker's own small overhead.

import type { AgentStore } from "../agent/store.ts";

export interface TimeSplit {
  wall_ms: number;
  tool_ms: number;
  wait_ms: number;
  model_ms: number;
}

/** A carried run spans several stages, so only events inside [from, to] count. */
export function runTimeSplit(agents: AgentStore, runId: string, from: number, to: number): TimeSplit {
  const rows = agents.db
    .query("SELECT ts, kind, data_json FROM events WHERE run_id = ? AND ts BETWEEN ? AND ? AND kind IN ('tool-call', 'tool-result', 'model-wait') ORDER BY seq")
    .all(runId, from, to) as Array<{ ts: number; kind: string; data_json: string }>;
  const open = new Map<string, number>();
  let tool = 0;
  let wait = 0;
  for (const e of rows) {
    const d = JSON.parse(e.data_json) as { id?: string; waitMs?: number };
    if (e.kind === "model-wait") wait += d.waitMs ?? 0;
    else if (e.kind === "tool-call" && d.id) open.set(d.id, e.ts);
    else if (e.kind === "tool-result" && d.id) {
      const start = open.get(d.id);
      if (start !== undefined) tool += e.ts - start;
      open.delete(d.id);
    }
  }
  // A call with no result was still running when the window ended (a cancel, a timeout): that time is the tool's.
  for (const start of open.values()) tool += to - start;
  const wall = Math.max(0, to - from);
  tool = Math.min(tool, wall); // Parallel calls overlap.
  return { wall_ms: wall, tool_ms: tool, wait_ms: wait, model_ms: Math.max(0, wall - tool - wait) };
}

export function addSplits(a: TimeSplit, b: TimeSplit): TimeSplit {
  return { wall_ms: a.wall_ms + b.wall_ms, tool_ms: a.tool_ms + b.tool_ms, wait_ms: a.wait_ms + b.wait_ms, model_ms: a.model_ms + b.model_ms };
}

export const NO_TIME: TimeSplit = { wall_ms: 0, tool_ms: 0, wait_ms: 0, model_ms: 0 };
