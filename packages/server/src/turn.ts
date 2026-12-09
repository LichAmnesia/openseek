// One agent turn on a thread: runSession + persistence, as SSE frames.
//
// Nobody approves tool calls here, so every mode runs tools unattended and the
// tool policy is what bounds them, as in an agent worker (AGENT-RUNTIME C4/C15).

import type { OpenSeekMessage } from "@openseek/provider";
import { combinePolicies, createCommandPolicy, createPathPolicy, runSession, type ReasoningEffort, type SessionState, type ToolPolicy } from "@openseek/session";
import type { AnyTool, ToolMode } from "@openseek/tool";
import type { AgentConfig, ThreadRecord } from "./types.ts";

/** Tools that wait on a human or flip modes: useless with nobody at the other end. */
const EXCLUDED_TOOLS = new Set(["ask_user_question", "enter_plan_mode", "exit_plan_mode", "enter_worktree", "exit_worktree"]);

const DEFAULT_MAX_STEPS = 100;
const MODES: readonly ToolMode[] = ["plan", "agent", "yolo"];
const EFFORTS: readonly ReasoningEffort[] = ["off", "high", "max"];

/** Writes stay inside cwd; destructive commands are refused. */
export function defaultThreadPolicy(cwd: string): ToolPolicy {
  return combinePolicies(createPathPolicy(cwd, { writeRoots: [cwd] }), createCommandPolicy(cwd, { roots: [cwd] }));
}

export interface TurnRequest {
  text: string;
  model?: string;
  mode: ToolMode;
  reasoningEffort: ReasoningEffort;
}

/** `content` is the documented field, `text` the original one. */
export function parseTurnRequest(body: unknown, agent: AgentConfig): TurnRequest | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "missing 'content' field" };
  const b = body as Record<string, unknown>;
  const text = [b.content, b.text].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (!text) return { error: "missing 'content' field" };
  if (b.provider !== undefined && b.provider !== agent.provider.id) {
    return { error: `provider '${String(b.provider)}' is not configured on this server (it runs '${agent.provider.id}')` };
  }
  if (b.model !== undefined && (typeof b.model !== "string" || !b.model)) return { error: "invalid 'model'" };
  const mode = b.mode ?? "agent";
  if (!MODES.includes(mode as ToolMode)) return { error: `invalid 'mode' (${MODES.join("|")})` };
  const effort = b.reasoningEffort ?? "off";
  if (!EFFORTS.includes(effort as ReasoningEffort)) return { error: `invalid 'reasoningEffort' (${EFFORTS.join("|")})` };
  return {
    text,
    ...(typeof b.model === "string" ? { model: b.model } : {}),
    mode: mode as ToolMode,
    reasoningEffort: effort as ReasoningEffort,
  };
}

export interface SseFrame {
  event: string;
  data: string;
}

const frame = (event: string, payload: unknown): SseFrame => ({ event, data: JSON.stringify(payload) });

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** History for runSession. Threads saved before wire history existed fall back to their text. */
function wireOf(t: ThreadRecord): OpenSeekMessage[] {
  if (t.wire) return t.wire;
  return t.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role, content: [{ type: "text", text: m.text }] }) as OpenSeekMessage);
}

/**
 * Run one turn, yielding SSE frames and saving as it goes. The caller holds the
 * thread exclusively. A provider error rolls the turn back, so a client retry
 * does not repeat the user message; tools it already ran are not undone.
 */
export async function* runThreadTurn(
  t: ThreadRecord,
  req: TurnRequest,
  agent: AgentConfig,
  signal: AbortSignal,
  save: (t: ThreadRecord) => void,
): AsyncGenerator<SseFrame, void, void> {
  const at = () => new Date().toISOString();
  const model = req.model ?? agent.model;
  const before = { messages: t.messages.length, wire: wireOf(t) };
  t.wire = [...before.wire, { role: "user", content: [{ type: "text", text: req.text }] }];
  t.messages.push({ role: "user", text: req.text, at: at() });
  save(t);

  const system: OpenSeekMessage[] = (agent.system ?? []).map((text) => ({ role: "system", content: [{ type: "text", text }] }));
  const state: SessionState = {
    messages: [...system, ...t.wire],
    mode: req.mode,
    reasoningEffort: req.reasoningEffort,
    model,
    provider: agent.provider.id,
  };
  const tools = new Map<string, AnyTool>([...agent.tools].filter(([name]) => !EXCLUDED_TOOLS.has(name)));

  let text = "";
  let failed = false;
  let cancelled = false;
  for await (const ev of runSession(state, {
    provider: agent.provider,
    model,
    tools,
    capability: agent.provider.capability(model),
    signal,
    apiKey: agent.apiKey,
    baseURL: agent.baseURL,
    cwd: agent.cwd,
    maxSteps: agent.maxSteps ?? DEFAULT_MAX_STEPS,
    toolPolicy: agent.toolPolicy ?? defaultThreadPolicy(agent.cwd),
    reasoningEffort: req.reasoningEffort,
  })) {
    if (ev.type === "text-delta") {
      text += ev.delta;
      yield frame("text-delta", { delta: ev.delta });
    } else if (ev.type === "thinking-delta") {
      yield frame("thinking-delta", { delta: ev.delta });
    } else if (ev.type === "tool-call") {
      yield frame("tool-call", { call: ev.call });
    } else if (ev.type === "tool-result") {
      yield frame("tool-result", { result: ev.result });
    } else if (ev.type === "assistant-turn") {
      t.wire = [...t.wire, ...ev.messages];
      save(t);
    } else if (ev.type === "usage-update") {
      t.usage.totalIn += ev.snapshot.totalIn;
      t.usage.totalOut += ev.snapshot.totalOut;
      t.usage.cacheCreation += ev.snapshot.cacheCreation ?? 0;
      t.usage.cacheRead += ev.snapshot.cacheRead ?? 0;
      yield frame("usage-update", { snapshot: ev.snapshot });
    } else if (ev.type === "turn-end") {
      yield frame("turn-end", { usage: ev.usage ?? null });
    } else if (ev.type === "error") {
      failed = true;
      yield frame("error", { message: errorMessage(ev.err) });
    } else if (ev.type === "cancelled") {
      cancelled = true;
      yield frame("cancelled", {});
    }
  }

  if (failed) {
    t.messages.length = before.messages;
    t.wire = before.wire;
    save(t);
    return;
  }
  // A cancelled turn keeps what the model said so far; assistant-turn already kept the wire side.
  if (text) t.messages.push({ role: "assistant", text, at: at() });
  save(t);
  if (!cancelled) yield frame("message.complete", { text });
}
