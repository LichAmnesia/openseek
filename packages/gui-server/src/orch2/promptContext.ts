// What the agent reads for a user message: the composer's chips (files, terminal excerpts,
// threads, …) become upstream's provider markers and context envelope.
//
// Upstream agents read an attached thread with a t3_thread_read tool; OpenSeek agents have no
// such tool, so an attached thread's conversation goes into the prompt instead.
import { projectComposerContextForProvider } from "@openseek-gui/shared/composerContextReferences";

import type { Json, OrchStore } from "./store.ts";

/** How much of an attached thread an agent gets: its latest messages, each cut short. */
const THREAD_MESSAGES = 40;
const MESSAGE_CHARS = 4000;

const THREAD_READ_HINT = /Read its history with t3_thread_read\([^\n]*?\) and page with afterPosition=nextPosition; /g;

function threadTranscript(store: OrchStore, threadId: string): string | null {
  const thread = store.threads.get(threadId);
  if (!thread || thread.deletedAt !== null) return null;
  const hidden = new Set(
    thread.runs.filter((run) => run.status === "rolled_back" || run.status === "queued").map((run) => run.id),
  );
  const messages = [...(thread.inheritedItems ?? []), ...thread.items]
    .filter((item) => item.type === "user_message" || item.type === "assistant_message")
    .filter((item) => !hidden.has(String(item.runId)) && String(item.text ?? "").trim() !== "")
    .slice(-THREAD_MESSAGES)
    .map((item) => {
      const text = String(item.text);
      const clipped = text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)}…` : text;
      return `${item.type === "user_message" ? "User" : "Assistant"}: ${clipped}`;
    });
  if (messages.length === 0) return null;
  return `<thread_history title=${JSON.stringify(thread.title)} threadId=${JSON.stringify(thread.id)}>\n${messages.join("\n\n")}\n</thread_history>`;
}

/** The text the agent gets for a user message item. */
export function providerText(store: OrchStore, item: Json | undefined): string {
  const text = String(item?.text ?? "");
  const context = item?.context as Json | undefined;
  const records = Array.isArray(context?.records) ? (context.records as Json[]) : [];
  let projected: string;
  try {
    projected = projectComposerContextForProvider({ text, records: records as never });
  } catch {
    return text;
  }
  const threads = records
    .filter((record) => record.kind === "thread" && typeof record.threadId === "string")
    .map((record) => threadTranscript(store, String(record.threadId)))
    .filter((transcript): transcript is string => transcript !== null);
  if (threads.length === 0) return projected;
  return `${projected.replace(THREAD_READ_HINT, "Its history follows below; ")}\n\n${threads.join("\n\n")}`;
}
