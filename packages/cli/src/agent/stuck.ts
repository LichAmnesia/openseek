// Stuck detection (OPEN-ISSUES F-7): a worker hammering the same policy denial
// or the same failing tool only burns its timeout (and model KV). End it early
// with a reason the scheduler can act on.

import type { ToolResult } from "@openseek/tool";

export const POLICY_DENY_LIMIT = 4;
export const TOOL_ERROR_LIMIT = 5;
/** Denials count only within this many recent tool calls: 4 spread across a long productive run is not a loop. */
export const POLICY_DENY_WINDOW = 30;
const SIMILARITY = 0.8;
const EDIT_TOOLS = new Set(["write", "edit", "apply_patch", "notebook_edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export interface StuckVerdict {
  kind: "policy" | "tool";
  /** Rule id (or `path-policy`) / tool name. */
  key: string;
  count: number;
  reason: string;
}

function tokensOf(text: string): Set<string> {
  // Digits vary between otherwise identical failures (pids, ports, timings, line numbers).
  return new Set(text.toLowerCase().slice(0, 4000).replace(/\d+/g, "#").split(/\s+/).filter(Boolean));
}

function nearIdentical(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 && b.size === 0) return true;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return shared / (a.size + b.size - shared) >= SIMILARITY;
}

/**
 * Did this result fail, and with what text? Shell tools report a non-zero exit
 * as text (`# exit N`); a silent one (grep with no match, `test -f`) is an
 * answer rather than a failure, so it has no text and the caller ignores it.
 */
function failureText(name: string, result: ToolResult): { failed: boolean; text: string | null } {
  if (result.kind === "error") return { failed: true, text: result.message };
  if (SHELL_TOOLS.has(name) && result.kind === "text") {
    const m = /^# exit (\S+)\n?/.exec(result.text);
    if (m && m[1] !== "0") {
      const body = result.text.slice(m[0].length).trim();
      return { failed: true, text: body.length > 0 ? body : null };
    }
  }
  return { failed: false, text: null };
}

export class StuckDetector {
  private toolCalls = 0;
  private readonly denies = new Map<string, number[]>();
  private readonly streaks = new Map<string, { tokens: Set<string>; count: number; sample: string }>();
  verdict: StuckVerdict | null = null;

  /** `rule` is the command-rule id; path-policy denials have none, so "same denial" means same message (same path). */
  noteDeny(rule: string | undefined, message: string): void {
    const key = rule ?? `path-policy: ${message}`;
    const recent = (this.denies.get(key) ?? []).filter((at) => this.toolCalls - at < POLICY_DENY_WINDOW);
    recent.push(this.toolCalls);
    this.denies.set(key, recent);
    if (recent.length >= POLICY_DENY_LIMIT && !this.verdict) {
      const label = rule ? `policy rule [${rule}]` : "path policy";
      this.verdict = {
        kind: "policy",
        key: rule ?? "path-policy",
        count: recent.length,
        reason: `${label} denied ${recent.length} times in the last ${POLICY_DENY_WINDOW} tool calls: ${message.slice(0, 200)}`,
      };
    }
  }

  noteResult(name: string, result: ToolResult): void {
    this.toolCalls += 1;
    const { failed, text } = failureText(name, result);
    if (!failed) {
      this.streaks.delete(name);
      // A real file change means the next identical failure is a new attempt, not a replay.
      if (EDIT_TOOLS.has(name)) this.streaks.clear();
      return;
    }
    if (text === null) return;
    const tokens = tokensOf(text);
    const streak = this.streaks.get(name);
    if (!streak || !nearIdentical(streak.tokens, tokens)) {
      this.streaks.set(name, { tokens, count: 1, sample: text });
      return;
    }
    streak.count += 1;
    if (streak.count >= TOOL_ERROR_LIMIT && !this.verdict) {
      this.verdict = {
        kind: "tool",
        key: name,
        count: streak.count,
        reason: `tool ${name} failed ${streak.count} times in a row with near-identical errors: ${streak.sample.slice(0, 200)}`,
      };
    }
  }
}
