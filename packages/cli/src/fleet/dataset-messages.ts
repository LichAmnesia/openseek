// Stored run messages → the OpenAI tool-calling shape training tools read, and the redaction applied before anything
// leaves the store. A tool result is written as the model saw it (file bodies dropped), not as the store keeps it.

import type { OpenSeekMessage } from "@openseek/provider";
import { replayableArgs, withoutFileBodies } from "@openseek/session";
import { NUDGE } from "../agent/submit-result.ts";

export interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  reasoning_content?: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
}

/** Reasoning from osp's content store, for messages the worker stored without it. */
export type ReasoningLookup = (message: OpenSeekMessage) => string | undefined;

/** One row of osp's `captured_turns`, in the order the requests were made. */
export interface CapturedTurn {
  reasoning_content: string | null;
  tool_calls_json: string | null;
  response_text: string | null;
  truncated: number;
}

/**
 * Pairs a run's assistant turns with its captured requests, in order. Captured turns the conversation lost (a retried
 * request, a summary) are passed over; a turn with tool calls pairs by call id, one without by its text, so two turns
 * with the same text get their own reasoning. A truncated capture takes its place in the order and gives nothing.
 */
export function alignReasoning(messages: OpenSeekMessage[], turns: CapturedTurn[]): Map<OpenSeekMessage, string> {
  const out = new Map<OpenSeekMessage, string>();
  const callIds = turns.map((t) => {
    try {
      return (JSON.parse(t.tool_calls_json ?? "[]") as Array<{ id?: unknown }>).map((c) => c.id);
    } catch {
      return [];
    }
  });
  let next = 0;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const ids = toolCallsOf(m).map((c) => c.id);
    const text = textOf(m);
    for (let i = next; i < turns.length; i++) {
      const turn = turns[i] as CapturedTurn;
      const same = ids.length > 0 ? ids.some((id) => callIds[i]?.includes(id)) : text !== "" && turn.response_text === text;
      if (!same) continue;
      next = i + 1;
      if (!turn.truncated && turn.reasoning_content && !reasoningOf(m)) out.set(m, turn.reasoning_content);
      break;
    }
  }
  return out;
}

export function textOf(m: OpenSeekMessage): string {
  return m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
}

export function reasoningOf(m: OpenSeekMessage): string {
  return m.reasoningContent ?? m.content.map((b) => (b.type === "thinking" ? b.text : "")).join("");
}

export function toolCallsOf(m: OpenSeekMessage): WireToolCall[] {
  return m.content.flatMap((b) => (b.type === "tool_call" ? [{ id: b.toolCallId, type: "function" as const, function: { name: b.toolName, arguments: JSON.stringify(replayableArgs(b.args)) } }] : []));
}

function resultText(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(withoutFileBodies(result));
}

/** One stored message; a stored tool message with several results becomes one message per result. */
export function toWire(m: OpenSeekMessage, lookup?: ReasoningLookup): WireMessage[] {
  if (m.role === "tool") {
    return m.content.flatMap((b) => (b.type === "tool_result" ? [{ role: "tool" as const, tool_call_id: b.toolCallId, content: resultText(b.result) }] : []));
  }
  if (m.role !== "assistant") return [{ role: m.role, content: textOf(m) }];
  const calls = toolCallsOf(m);
  const text = textOf(m);
  const reasoning = reasoningOf(m) || lookup?.(m) || "";
  return [{ role: "assistant", ...(text ? { content: text } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) }];
}

export function toWireAll(ms: OpenSeekMessage[], lookup?: ReasoningLookup): WireMessage[] {
  return ms.flatMap((m) => toWire(m, lookup));
}

/** The stage prompt without what a retry adds to it. */
export function basePrompt(prompt: string): string {
  const noNote = prompt.split("\n\n---\nNote from the previous attempt:")[0] ?? prompt;
  return noNote.startsWith("Earlier stages of job ") ? noNote.slice(noNote.indexOf("\n\n") + 2) : noNote;
}

/** The conversation ends with the model's submit_result: the "result recorded" reply after it is not a turn to learn. */
export function endAtSubmit(messages: WireMessage[]): WireMessage[] {
  const last = messages.at(-1);
  const before = messages.at(-2);
  const submitted = last?.role === "tool" && before?.tool_calls?.some((c) => c.function.name === "submit_result" && c.id === last.tool_call_id);
  return submitted ? messages.slice(0, -1) : messages;
}

/**
 * Where each dispatch on a thread starts in its stored messages. A carried dispatch adds one user turn; a nudge stays
 * inside its dispatch. Null when that does not add up (a delete-hold reopen adds a stage run and no turn): such a thread
 * cannot be cut, and nothing is guessed.
 */
export function dispatchStarts(messages: OpenSeekMessage[], dispatches: number): number[] | null {
  const users = messages.flatMap((m, i) => (m.role === "user" && !m.content.some((b) => b.type === "text" && b.text === NUDGE) ? [i] : []));
  if (users.length !== dispatches) return null;
  return [0, ...users.slice(1)];
}

// The same rules as osp's content store (src/proxy/content.rs). Paths and code stay: path errors are what the data is for.
const SHAPES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "PRIVATE_KEY"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "API_KEY"],
  [/AIza[0-9A-Za-z_-]{35}/g, "GOOGLE_KEY"],
  [/\bgh[pousr]_[A-Za-z0-9_]{30,}/g, "GITHUB_TOKEN"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "GITHUB_TOKEN"],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "SLACK_TOKEN"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AWS_KEY"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, "JWT"],
];
const URL_AUTH = /:\/\/[^/\s:@]+:[^/\s@]+@/g;
// The name may sit in quotes, escaped or not (`\"api_key\": \"…\"` is the shape of tool arguments inside a message).
const NAMED_SECRET = /((?:[a-z0-9_-]*(?:authorization|api[-_]?key|access[-_]?key|secret|password|passwd)[a-z0-9_-]*|[a-z0-9_-]*token)\\?["']?\s*[:=]\s*\\?["']?(?:(?:bearer|basic|token)\s+)?)([^\s"'\\,;(){}[\]<>]{8,})/gi;

function looksLikePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("./") || value.startsWith("../") || value.startsWith("~/");
}

export function redactString(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [pattern, kind] of SHAPES) {
    out = out.replace(pattern, () => {
      count += 1;
      return `[REDACTED:${kind}]`;
    });
  }
  out = out.replace(URL_AUTH, () => {
    count += 1;
    return "://[REDACTED:URL_AUTH]@";
  });
  out = out.replace(NAMED_SECRET, (match: string, head: string, value: string, offset: number, source: string) => {
    // `token = getToken()` is code, not a value.
    if (looksLikePath(value) || source[offset + match.length] === "(") return match;
    count += 1;
    return `${head}[REDACTED:SECRET]`;
  });
  return { text: out, count };
}

/** Redacts every string in a row. */
export function redactRow<T>(row: T, onHit: (count: number) => void): T {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const r = redactString(value);
      if (r.count) onHit(r.count);
      return r.text;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(row) as T;
}
