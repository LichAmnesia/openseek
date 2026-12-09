// `turn_policy_repair`: a turn the policy refused, paired with the turn that then got the same tool through. The pair
// shares the context before the refusal, so the model learns to write the second call first time. A deny event names
// no tool call, and is written before the call's own event, so it is matched to the stored error result it produced.

import type { OpenSeekMessage } from "@openseek/provider";
import { type WireMessage, toolCallsOf } from "./dataset-messages.ts";

export interface DenyEvent {
  seq: number;
  tool: string;
  rule?: string;
  message: string;
}

export interface TurnPair {
  seq: number;
  rule: string;
  tool: string;
  message: string;
  /** Index in the stored messages: the context is everything before it. */
  rejectedIndex: number;
  chosenIndex: number;
}

export type TurnPairSkip = "deny_not_in_messages" | "no_followup_turn" | "interrupted_by_user_turn" | "no_successful_retry";

interface StoredResult {
  callId: string;
  result: unknown;
  isError: boolean;
}

function resultsOf(messages: OpenSeekMessage[]): Map<string, StoredResult> {
  const out = new Map<string, StoredResult>();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const b of m.content) if (b.type === "tool_result") out.set(b.toolCallId, { callId: b.toolCallId, result: b.result, isError: b.isError === true });
  }
  return out;
}

function errorMessage(r: StoredResult): string | null {
  const v = r.result as { kind?: unknown; message?: unknown } | null;
  return v && typeof v === "object" && v.kind === "error" && typeof v.message === "string" ? v.message : null;
}

/** Ran and worked: not refused, no tool error, and for a shell command a zero exit. */
export function succeeded(r: StoredResult | undefined): boolean {
  if (!r || r.isError || errorMessage(r) !== null) return false;
  const text = (r.result as { kind?: unknown; text?: unknown } | null)?.text;
  // `# exit ?` is a command that was killed or timed out.
  const exit = typeof text === "string" ? /^# exit (\S+)/.exec(text) : null;
  return !exit || exit[1] === "0";
}

/** Pairs of one run. The fix must come in one of the next two assistant turns. */
export function turnPolicyPairs(messages: OpenSeekMessage[], denies: DenyEvent[]): { pairs: TurnPair[]; skipped: Partial<Record<TurnPairSkip, number>> } {
  const skipped: Partial<Record<TurnPairSkip, number>> = {};
  const skip = (why: TurnPairSkip) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  const results = resultsOf(messages);
  const callAt = new Map<string, { index: number; name: string }>();
  const assistants: number[] = [];
  messages.forEach((m, index) => {
    if (m.role !== "assistant") return;
    assistants.push(index);
    for (const c of toolCallsOf(m)) callAt.set(c.id, { index, name: c.function.name });
  });

  const denied = new Set<string>();
  const firstDenyAt = new Map<number, DenyEvent>();
  for (const d of [...denies].sort((a, b) => a.seq - b.seq)) {
    const hit = [...results.values()].find((r) => !denied.has(r.callId) && errorMessage(r) === d.message && callAt.get(r.callId)?.name === d.tool);
    const at = hit ? callAt.get(hit.callId) : undefined;
    if (!hit || !at) {
      skip("deny_not_in_messages");
      continue;
    }
    denied.add(hit.callId);
    if (!firstDenyAt.has(at.index)) firstDenyAt.set(at.index, d);
  }

  const pairs: TurnPair[] = [];
  for (const [index, deny] of [...firstDenyAt].sort((a, b) => a[0] - b[0])) {
    const turn = assistants.indexOf(index);
    let chosen: number | null = null;
    let why: TurnPairSkip = "no_successful_retry";
    if (assistants[turn + 1] === undefined) why = "no_followup_turn";
    for (const k of [1, 2]) {
      const next = assistants[turn + k];
      if (next === undefined) break;
      // A human or nudge turn in between changed the context: this is no longer the same question.
      if (messages.slice(index + 1, next).some((m) => m.role === "user" || m.role === "system")) {
        why = "interrupted_by_user_turn";
        break;
      }
      const calls = toolCallsOf(messages[next] as OpenSeekMessage);
      // Every call of the turn must have worked: a turn with a refused or failed sibling is no correction.
      if (calls.some((c) => c.function.name === deny.tool) && calls.every((c) => !denied.has(c.id) && succeeded(results.get(c.id)))) {
        chosen = next;
        break;
      }
    }
    if (chosen === null) {
      skip(why);
      continue;
    }
    pairs.push({ seq: deny.seq, rule: deny.rule ?? "path-policy", tool: deny.tool, message: deny.message, rejectedIndex: index, chosenIndex: chosen });
  }
  return { pairs, skipped };
}

/** The refused or corrected turn alone: its reasoning and text would talk about the refusal the pair erases. */
export function callsOnly(message: WireMessage): WireMessage {
  return { role: "assistant", ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) };
}
