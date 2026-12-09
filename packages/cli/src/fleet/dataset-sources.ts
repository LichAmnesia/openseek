// Where `fleet dataset` gets its inputs: the split, the pipelines a name covers, their gate commands, and osp's content store.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { OpenSeekMessage } from "@openseek/provider";
import { alignReasoning, type CapturedTurn, type ReasoningLookup } from "./dataset-messages.ts";
import type { FleetLedger } from "./ledger.ts";
import { loadPipeline } from "./pipeline.ts";

export type Side = "train" | "holdout";

export function splitOf(seed: string, jobId: string, holdoutRatio: number): Side {
  const hash = createHash("sha256").update(`${seed}:${jobId}`).digest();
  return hash.readUInt32BE(0) / 2 ** 32 < holdoutRatio ? "holdout" : "train";
}

/** Exact name first, otherwise `<name>-*`: OB314 ran as ob314-conv, ob314-repair, … */
export function resolvePipelines(ledger: FleetLedger, name: string): string[] {
  const all = (ledger.db.query("SELECT DISTINCT pipeline FROM jobs ORDER BY pipeline").all() as Array<{ pipeline: string }>).map((r) => r.pipeline);
  return all.includes(name) ? [name] : all.filter((p) => p.startsWith(`${name}-`));
}

/** The stage gates of each pipeline, from the file its daemon last ran. Absent when that file is gone. */
export async function gateCommands(ledger: FleetLedger, pipelines: string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  for (const name of pipelines) {
    const path = ledger.daemon(name)?.pipeline_path;
    if (!path) continue;
    try {
      const loaded = await loadPipeline(path);
      out.set(name, new Map(loaded.def.stages.flatMap((s) => (s.gate ? [[s.id, s.gate] as [string, string]] : []))));
    } catch {
      // Reported by the row's null gate command.
    }
  }
  return out;
}

/** Opens osp's content store read-only; null when it cannot be read. */
export function openContentDb(path: string): Database | null {
  try {
    const db = new Database(path, { readonly: true });
    db.query("SELECT 1 FROM captured_turns LIMIT 1").get();
    return db;
  } catch {
    return null;
  }
}

export function contentLookup(db: Database | undefined, executionId: string, messages: OpenSeekMessage[]): ReasoningLookup | undefined {
  if (!db) return undefined;
  const turns = db.query("SELECT reasoning_content, tool_calls_json, response_text, truncated FROM captured_turns WHERE execution_id = ? ORDER BY at_ms, rowid").all(executionId) as CapturedTurn[];
  if (turns.length === 0) return undefined;
  const aligned = alignReasoning(messages, turns);
  return (message) => aligned.get(message);
}
