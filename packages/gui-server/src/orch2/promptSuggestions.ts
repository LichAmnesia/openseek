// Predicted next prompts, as upstream samples them after a turn: when "prompt suggestions" is on,
// a finished run asks the text writer what the user is likely to type next. Suggestions are not
// persisted; a new run in the thread clears its suggestion, and only the latest few are kept.
import type { RunDoc, ThreadDoc } from "./store.ts";

export const PROMPT_SUGGESTION_PROMPT =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. If there is no clear next step, reply with nothing.";

const MAX_SUGGESTIONS = 32;
const CONTEXT_CHARS = 6000;

export interface PromptSuggestion {
  readonly runId: string;
  readonly text: string;
}

export interface PromptSuggestionsOptions {
  readonly enabled: () => boolean;
  /** The writer's reply, or null. */
  readonly complete: (prompt: string, signal: AbortSignal) => Promise<string | null>;
  /** Whether the thread still exists and is not deleted. */
  readonly live: (threadId: string) => boolean;
}

/** The conversation's last exchanges, newest last, cut to fit the writer's prompt. */
export function conversationExcerpt(doc: ThreadDoc): string {
  const lines: string[] = [];
  let size = 0;
  for (let index = doc.items.length - 1; index >= 0 && size < CONTEXT_CHARS; index--) {
    const item = doc.items[index]!;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const line = `${item.type === "user_message" ? "User" : "Assistant"}: ${text.slice(0, 2000)}`;
    lines.unshift(line);
    size += line.length;
  }
  return lines.join("\n\n");
}

/** Cleans a writer's reply into one suggestion, or null when it gave none worth showing. */
export function cleanSuggestion(text: string | null, lastUserText: string, attachmentsOnLast: boolean): string | null {
  if (!text) return null;
  const line = text
    .trim()
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean)
    ?.replace(/^(user|next message)\s*:\s*/i, "")
    .replace(/^["'`]|["'`]$/g, "")
    .trim();
  if (!line || line.length > 300) return null;
  if (/^(nothing|none|n\/a)\.?$/i.test(line)) return null;
  // Accepting a suggestion inserts only text, so repeating an attachment prompt would drop them.
  if (attachmentsOnLast && line.toLowerCase() === lastUserText.trim().toLowerCase()) return null;
  return line;
}

export class PromptSuggestions {
  private readonly suggestions = new Map<string, PromptSuggestion>();
  private readonly listeners = new Map<string, Set<(suggestion: PromptSuggestion | null) => void>>();
  private readonly pending = new Map<string, AbortController>();

  constructor(private readonly options: PromptSuggestionsOptions) {}

  /** The dispatcher's run observer. */
  observe(doc: ThreadDoc, run: RunDoc, phase: "started" | "finished"): void {
    this.pending.get(doc.id)?.abort();
    this.pending.delete(doc.id);
    if (phase === "started") {
      this.set(doc.id, null);
      return;
    }
    if (run.status !== "completed" || !this.options.enabled()) return;
    const excerpt = conversationExcerpt(doc);
    if (!excerpt) return;
    const lastUser = [...doc.items].reverse().find((item) => item.type === "user_message");
    const attachments = Array.isArray(lastUser?.attachments) && lastUser.attachments.length > 0;
    const controller = new AbortController();
    this.pending.set(doc.id, controller);
    const timeout = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    void this.options
      .complete(`${PROMPT_SUGGESTION_PROMPT}\n\n<conversation>\n${excerpt}\n</conversation>`, timeout)
      .catch(() => null)
      .then((reply) => {
        if (controller.signal.aborted) return;
        this.pending.delete(doc.id);
        const text = cleanSuggestion(reply, String(lastUser?.text ?? ""), attachments);
        if (text) this.set(doc.id, { runId: run.id, text });
      });
  }

  get(threadId: string): PromptSuggestion | null {
    const suggestion = this.suggestions.get(threadId) ?? null;
    return suggestion && this.options.live(threadId) ? suggestion : null;
  }

  /** Calls `listener` with the current suggestion, then with each change; returns the unsubscribe. */
  subscribe(threadId: string, listener: (suggestion: PromptSuggestion | null) => void): () => void {
    const set = this.listeners.get(threadId) ?? new Set();
    this.listeners.set(threadId, set);
    set.add(listener);
    listener(this.get(threadId));
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(threadId);
    };
  }

  private set(threadId: string, suggestion: PromptSuggestion | null): void {
    const before = this.suggestions.get(threadId) ?? null;
    if (suggestion === null && before === null) return;
    this.suggestions.delete(threadId);
    if (suggestion) {
      this.suggestions.set(threadId, suggestion);
      for (const key of this.suggestions.keys()) {
        if (this.suggestions.size <= MAX_SUGGESTIONS) break;
        this.suggestions.delete(key);
      }
    }
    for (const listener of this.listeners.get(threadId) ?? []) listener(suggestion);
  }
}
