// Pure rules the scheduler applies to worker runs: how big a thread really is
// (R-3), whether a thread may carry into a stage's policy (R-4), and what a
// stuck worker's retry looks like (F-7).

import { type RunPolicy, type RunRow, runEnv } from "../agent/store.ts";
import type { StageRunRow } from "./ledger.ts";

/**
 * Tokens a run's thread will cost on its next request: what the provider last reported, else
 * ≈3 chars/token over the stored messages (keeps JSON / code on the safe side).
 */
export function threadTokens(run: Pick<RunRow, "last_prompt_tokens" | "messages_json">): number {
  if (run.last_prompt_tokens && run.last_prompt_tokens > 0) return run.last_prompt_tokens;
  return Math.ceil((run.messages_json?.length ?? 0) / 3);
}

function canonical(p: RunPolicy | undefined): string {
  const list = (xs?: string[]) => [...(xs ?? [])].sort();
  return JSON.stringify({
    allowRules: list(p?.allowRules),
    enableRules: list(p?.enableRules),
    denyCommands: list(p?.denyCommands),
    sandbox: p?.sandbox ?? "auto",
    writePaths: list(p?.writePaths),
  });
}

export function samePolicy(a: RunPolicy | undefined, b: RunPolicy | undefined): boolean {
  return canonical(a) === canonical(b);
}

/** What a run was created with and keeps for life. */
export interface RunContext {
  env: Record<string, string>;
  readRoots: string[];
  writeRoots: string[];
}

function canonicalContext(c: RunContext): string {
  return JSON.stringify([Object.entries(c.env).sort(([a], [b]) => a.localeCompare(b)), [...c.readRoots].sort(), [...c.writeRoots].sort()]);
}

/** May a thread carry into a stage that needs `want`? A dead FLEET_CDP_URL or a removed snapshot root must not come along. */
export function sameContext(run: Pick<RunRow, "env_json" | "read_roots_json" | "write_roots_json">, want: RunContext): boolean {
  const list = (json: string) => JSON.parse(json || "[]") as string[];
  return canonicalContext({ env: runEnv(run), readRoots: list(run.read_roots_json), writeRoots: list(run.write_roots_json) }) === canonicalContext(want);
}

/** Errors the worker's stuck detector records (repeating denials / tool failures / no progress). */
export const STUCK_ERROR = /^stuck:/;

export function stuckNote(error: string): string {
  return (
    `The previous worker on this stage was stopped because it was stuck: ${error.replace(STUCK_ERROR, "").trim()}\n` +
    "Do not repeat that approach. Find a different way, or call submit_result with status=blocked and say what you need."
  );
}

/** Did the last run before `srId` on this stage also end stuck? (Other outcomes in between start the count over.) */
export function isRepeatStuck(runs: Pick<StageRunRow, "id" | "stage" | "status" | "summary">[], srId: number, stageId: string): boolean {
  const prev = runs.filter((r) => r.stage === stageId && r.id < srId).at(-1);
  return prev?.status === "failed" && STUCK_ERROR.test(prev.summary ?? "");
}
