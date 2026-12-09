// What a tool result may cost in context (OPEN-ISSUES P9). A single oversized result fails the
// next request and compaction cannot help, because the newest steps are what it keeps.

import type { ToolResult } from "@openseek/tool";

/** Above `read`'s own cap, so its note (which says where to continue) is the one a model normally sees. */
export const MAX_TOOL_RESULT_CHARS = 120_000;
const HEAD_SHARE = 0.8;

function boundText(text: string, name: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * HEAD_SHARE);
  const tail = MAX_TOOL_RESULT_CHARS - head;
  const note = `\n…[${name} output truncated: kept the first ${head} and last ${tail} of ${text.length} characters. Narrow the call to see the rest.]\n`;
  return `${text.slice(0, head)}${note}${text.slice(-tail)}`;
}

export function boundToolResult(result: ToolResult, name: string): ToolResult {
  if (result.kind === "text") return { kind: "text", text: boundText(result.text, name) };
  if (result.kind === "error") return { kind: "error", message: boundText(result.message, name) };
  return result;
}

/**
 * A diff result as the conversation keeps it: the path, not both versions of the file. The model wrote the change,
 * and replaying the bodies on every request made edits 45% of all tool-result characters on real runs. The event
 * stream keeps the full result for whoever renders it.
 */
export function withoutFileBodies(result: unknown): unknown {
  if (result !== null && typeof result === "object" && (result as { kind?: unknown }).kind === "diff") {
    return { kind: "diff", path: (result as { path?: unknown }).path };
  }
  return result;
}
