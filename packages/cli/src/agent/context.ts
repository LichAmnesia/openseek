// Worker context control (OPEN-ISSUES R-2, R-5). Tool results stay until the context
// is actually large: past 50% of the model window the oldest are cleared in one batch,
// down to 35%. Clearing less often keeps what the model read (clearing everything but
// the last few made it misremember files) and keeps the server's prefix cache valid
// between batches. Past ~70% the older history is folded into a summary (autoCompact).

import { type LLMProvider, LOCAL_PROVIDER_IDS, type OpenSeekMessage, type ProbeResult, type ProviderCapability, probeEndpoint } from "@openseek/provider";
import { autoCompact, runSession, sessionMemoryCompact } from "@openseek/session";
import type { ModelCall } from "./model-call.ts";

/** Never cleared, whatever the pressure: the steps the model is working from right now. */
export const KEEP_TOOL_RESULTS = 5;
export const CLEAR_TRIGGER = 0.5;
export const CLEAR_TARGET = 0.35;
export const SUMMARY_TRIGGER = 0.7;
/** Cleared first: running the same call again gives the content back. */
const REREADABLE = new Set(["read", "grep", "glob", "ls", "list", "notebook_read"]);
export const CLEARED_PREFIX = "[Tool result cleared to save context:";
/** The model rejected the prompt as too long (vLLM / OpenAI / Anthropic wordings). */
export const CONTEXT_OVERFLOW = /maximum context length|context[_ ]length[_ ]exceeded|prompt is too long|input tokens exceed|too many (input )?tokens/i;
/** Per run: each try clears more, and an overflow that survives this many is not about tool results. */
export const MAX_OVERFLOW_RECOVERIES = 3;
/** First try: results above this share of the window, read as characters. */
const OVERFLOW_LARGE_SHARE = 0.1;
/** Above this a failed summarizer falls back to a plain digest instead of waiting for the next step. */
const SUMMARY_FORCE = 0.9;
const TAIL_SHARE = 0.2;
const SUMMARY_SHARE = 0.15;
const INPUT_SHARE = 0.5;
/** Re-summarize only after this much growth if a summary could not get below the trigger. */
const REGROWTH_SHARE = 0.1;
/** Conservative for code and CJK; corrected by provider usage as soon as a request reports it. */
const CHARS_PER_TOKEN = 3;

const CONTINUE_NOTE =
  "Earlier work in this session was compacted into the summary above; every file change it describes is on disk. Continue the task from where it stops.";

const SUMMARY_SYSTEM =
  "You compress the work log of a coding agent so it can continue with less context. Reply with the summary only, using these headings: " +
  "Done so far; Files changed (exact paths); Findings and decisions; Current state and open problems; Next step. " +
  "Keep exact paths, identifiers, commands and error messages. Do not invent anything.";

const size = (v: unknown): number => JSON.stringify(v).length;

export type Summarizer = (messages: OpenSeekMessage[]) => Promise<string>;

export interface Compaction {
  summary: "llm" | "digest";
  beforeTokens: number;
  afterTokens: number;
  droppedMessages: number;
}

export interface PreparedContext {
  messages: OpenSeekMessage[];
  /** Results cleared in this batch, when there was one. */
  cleared?: { results: number; beforeTokens: number; afterTokens: number };
  compaction?: Compaction;
  compactError?: string;
}

interface SummarySplit {
  head: OpenSeekMessage[];
  /** A user message from before the tail that must survive verbatim (the current task). */
  lastUser: OpenSeekMessage | null;
  middle: OpenSeekMessage[];
  tail: OpenSeekMessage[];
}

/**
 * Keep the system prompt, the original task, the latest task and the most
 * recent steps; everything else is summarized. The tail never starts on a
 * `tool` message: a result without its call is a 400 on most servers.
 */
export function splitForSummary(messages: OpenSeekMessage[], tailChars: number): SummarySplit | null {
  let sys = 0;
  while (messages[sys]?.role === "system") sys += 1;
  let start = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i > sys; i--) {
    used += size(messages[i]);
    start = i;
    if (used >= tailChars && messages[i]?.role !== "tool") break;
  }
  while (start > sys && messages[start]?.role === "tool") start -= 1;

  const pre = messages.slice(sys, start);
  const tail = messages.slice(start);
  const firstUser = pre.find((m) => m.role === "user") ?? null;
  const lastInPre = pre.findLast((m) => m.role === "user") ?? null;
  const lastUser = lastInPre !== firstUser && !tail.some((m) => m.role === "user") ? lastInPre : null;
  const middle = pre.filter((m) => m !== firstUser && m !== lastUser);
  if (middle.length === 0) return null;
  return { head: [...messages.slice(0, sys), ...(firstUser ? [firstUser] : [])], lastUser, middle, tail };
}

/** Flatten messages for the summarizer, bounded so summarizing can never overflow by itself. */
export function renderForSummary(messages: OpenSeekMessage[], maxChars: number): string {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const lines: string[] = [];
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "text") lines.push(`[${m.role}] ${clip(b.text, 4000)}`);
      else if (b.type === "tool_call") lines.push(`[call] ${b.toolName} ${clip(JSON.stringify(b.args), 600)}`);
      else if (b.type === "tool_result") lines.push(`[result] ${clip(typeof b.result === "string" ? b.result : JSON.stringify(b.result), 1200)}`);
    }
  }
  const text = lines.join("\n");
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars / 4);
  return `${text.slice(0, headChars)}\n…[log omitted]…\n${text.slice(text.length - (maxChars - headChars))}`;
}

/** Replace the oldest tool results, re-readable ones first, until about `charsToFree` are gone. */
export function clearToolResults(messages: OpenSeekMessage[], charsToFree: number, keep = KEEP_TOOL_RESULTS, minChars = 0): { messages: OpenSeekMessage[]; cleared: number } {
  const calls = new Map<string, { name: string; args: unknown }>();
  const results: Array<{ msg: number; block: number; id: string; chars: number }> = [];
  messages.forEach((m, msg) => {
    m.content.forEach((b, block) => {
      if (b.type === "tool_call") calls.set(b.toolCallId, { name: b.toolName, args: b.args });
      else if (b.type === "tool_result") {
        const text = typeof b.result === "string" ? b.result : JSON.stringify(b.result);
        if (!text.startsWith(CLEARED_PREFIX)) results.push({ msg, block, id: b.toolCallId, chars: text.length });
      }
    });
  });
  const eligible = results.slice(0, Math.max(0, results.length - keep));
  const rereadable = (r: { id: string }) => REREADABLE.has(calls.get(r.id)?.name ?? "");
  const ordered = [...eligible.filter(rereadable), ...eligible.filter((r) => !rereadable(r))];
  const chosen = new Map<string, string>();
  let freed = 0;
  for (const r of ordered) {
    if (freed >= charsToFree) break;
    if (r.chars < minChars) continue;
    const call = calls.get(r.id);
    const what = call ? `${call.name} ${JSON.stringify(call.args).slice(0, 200)}` : "an earlier call";
    const marker = `${CLEARED_PREFIX} ${what}. Run it again before relying on its content.]`;
    if (marker.length >= r.chars) continue; // Already smaller than its marker: clearing would only lose it.
    chosen.set(`${r.msg}:${r.block}`, marker);
    freed += r.chars - marker.length;
  }
  if (chosen.size === 0) return { messages, cleared: 0 };
  const out = messages.map((m, msg) => {
    if (!m.content.some((_b, block) => chosen.has(`${msg}:${block}`))) return m;
    return {
      ...m,
      content: m.content.map((b, block) => {
        const marker = chosen.get(`${msg}:${block}`);
        return marker && b.type === "tool_result" ? { ...b, result: marker } : b;
      }),
    };
  });
  return { messages: out, cleared: chosen.size };
}

/**
 * The server rejected the prompt, so nothing the character estimate said can be trusted. Unlike normal clearing this
 * may take the newest results, which is where an oversized one sits: first the large ones, then all of them.
 */
export function shrinkAfterOverflow(messages: OpenSeekMessage[], window: number, attempt: number): { messages: OpenSeekMessage[]; cleared: number } {
  const minChars = attempt === 0 ? window * OVERFLOW_LARGE_SHARE : 0;
  return clearToolResults(messages, Number.POSITIVE_INFINITY, 0, minChars);
}

export class ContextManager {
  private lastPrompt: { tokens: number; chars: number } | null = null;
  private nextSummaryAt: number;

  constructor(
    private readonly window: number,
    private readonly summarize: Summarizer,
  ) {
    this.nextSummaryAt = window * SUMMARY_TRIGGER;
  }

  /** Record the prompt tokens the provider reported for a request built from `sent`. */
  observe(promptTokens: number, sent: OpenSeekMessage[]): void {
    this.lastPrompt = { tokens: promptTokens, chars: size(sent) };
  }

  /** Provider-reported size plus the change since that request, else characters alone. */
  estimate(messages: OpenSeekMessage[]): number {
    const chars = size(messages);
    if (!this.lastPrompt) return Math.ceil(chars / CHARS_PER_TOKEN);
    return Math.max(0, Math.ceil(this.lastPrompt.tokens + (chars - this.lastPrompt.chars) / CHARS_PER_TOKEN));
  }

  async prepare(messages: OpenSeekMessage[]): Promise<PreparedContext> {
    if (this.window <= 0) return { messages };
    const start = this.estimate(messages);
    let cleared: PreparedContext["cleared"];
    let micro = messages;
    if (start >= this.window * CLEAR_TRIGGER) {
      const r = clearToolResults(messages, (start - this.window * CLEAR_TARGET) * CHARS_PER_TOKEN);
      if (r.cleared > 0) {
        micro = r.messages;
        cleared = { results: r.cleared, beforeTokens: start, afterTokens: this.estimate(micro) };
      }
    }
    const withCleared = (ctx: PreparedContext): PreparedContext => (cleared ? { ...ctx, cleared } : ctx);
    const beforeTokens = this.estimate(micro);
    if (beforeTokens < this.nextSummaryAt) return withCleared({ messages: micro });
    const split = splitForSummary(micro, this.window * TAIL_SHARE * CHARS_PER_TOKEN);
    if (!split) return withCleared({ messages: micro });

    let summary: Compaction["summary"] = "llm";
    const summarizer: Summarizer = async (mid) => {
      try {
        const text = (await this.summarize(mid)).trim();
        if (text) return text.slice(0, this.window * SUMMARY_SHARE * CHARS_PER_TOKEN);
      } catch (e) {
        if (beforeTokens < this.window * SUMMARY_FORCE) throw e;
      }
      summary = "digest";
      let digest = "";
      await sessionMemoryCompact({ messages: mid }, {
        onWrite: async (d) => {
          digest = d;
        },
      });
      return digest;
    };
    const bridge: OpenSeekMessage = split.lastUser ?? { role: "user", content: [{ type: "text", text: CONTINUE_NOTE }] };
    let folded: OpenSeekMessage[];
    try {
      folded = (await autoCompact({ messages: [...split.middle, bridge] }, { summarizer })).messages;
    } catch (e) {
      return withCleared({ messages: micro, compactError: e instanceof Error ? e.message : String(e) });
    }
    // The bridge keeps roles alternating; a tail that opens with a user message does not need it.
    const body = split.lastUser || split.tail[0]?.role !== "user" ? folded : folded.slice(0, -1);
    const out = [...split.head, ...body, ...split.tail];

    this.lastPrompt = null;
    const afterTokens = this.estimate(out);
    this.nextSummaryAt = Math.max(this.window * SUMMARY_TRIGGER, afterTokens + this.window * REGROWTH_SHARE);
    return withCleared({ messages: out, compaction: { summary, beforeTokens, afterTokens, droppedMessages: micro.length - out.length } });
  }
}

export interface SummarizerOptions {
  provider: LLMProvider;
  model: string;
  capability: ProviderCapability;
  window: number;
  signal: AbortSignal;
  apiKey?: string;
  baseURL?: string;
  extraHeaders?: Record<string, string>;
  /** Records this request as a `model-call` event. */
  startCall?: () => ModelCall;
  /** The summary request queues at the model server like any other. */
  onRequest: () => void;
  onFirstOutput: () => void;
  onDone: () => void;
  onUsage: (inputTokens: number, outputTokens: number) => void;
}

/** Summarize through the worker's own model. No tools, one step. */
export function llmSummarizer(o: SummarizerOptions): Summarizer {
  return async (messages) => {
    const log = renderForSummary(messages, o.window * INPUT_SHARE * CHARS_PER_TOKEN);
    const state = {
      messages: [
        { role: "system", content: [{ type: "text", text: SUMMARY_SYSTEM }] },
        { role: "user", content: [{ type: "text", text: log }] },
      ] as OpenSeekMessage[],
      mode: "yolo" as const,
      reasoningEffort: "off" as const,
      model: o.model,
      provider: o.provider.id,
    };
    let text = "";
    let failure: unknown = null;
    o.onRequest();
    const call = o.startCall?.();
    for await (const ev of runSession(state, {
      provider: o.provider,
      model: o.model,
      tools: new Map(),
      capability: o.capability,
      signal: o.signal,
      apiKey: o.apiKey,
      baseURL: o.baseURL,
      maxSteps: 1,
      onFirstOutput: () => {
        call?.firstOutput();
        o.onFirstOutput();
      },
      ...(o.extraHeaders ? { extraHeaders: { ...o.extraHeaders, ...call?.headers } } : {}),
    })) {
      call?.observe(ev);
      if (ev.type === "text-delta") text += ev.delta;
      else if (ev.type === "error") failure = ev.err;
      else if (ev.type === "cancelled") failure = new Error("summary request aborted");
      else if (ev.type === "turn-end") o.onUsage(ev.usage?.inputTokens ?? 0, ev.usage?.outputTokens ?? 0);
    }
    call?.finish(failure, o.signal.aborted);
    o.onDone();
    if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
    return text;
  };
}

/**
 * The static capability of a self-hosted provider is a placeholder (vllm says
 * 32K for every model); the server knows the real window (`max_model_len`).
 */
export async function resolveContextWindow(
  providerId: string,
  model: string,
  baseURL: string | undefined,
  capability: ProviderCapability,
  opts: { apiKey?: string; probe?: (url: string, o: { apiKey?: string }) => Promise<Pick<ProbeResult, "ok" | "models">> } = {},
): Promise<number> {
  if (!baseURL || !LOCAL_PROVIDER_IDS.has(providerId)) return capability.contextWindow;
  const probe = opts.probe ?? probeEndpoint;
  const r = await probe(baseURL, { apiKey: opts.apiKey }).catch(() => null);
  return r?.models.find((m) => m.id === model)?.contextWindow ?? capability.contextWindow;
}
