// Maps openseek tool calls onto upstream turn items, so the timeline renders them with
// upstream's own rows: shell commands as command_execution, edits as file_change, web
// searches as web_search, and everything else as dynamic_tool.
import type { Json } from "./store.ts";

/** What a tool call ended with, in openseek's ToolResult shape. */
export type ToolOutcome =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "diff"; readonly before: string; readonly after: string; readonly path: string }
  | { readonly kind: "error"; readonly message: string };

const COMMAND_TOOLS = new Set(["bash", "powershell", "monitor"]);
const FILE_TOOLS = new Set(["write", "edit", "apply_patch", "notebook_edit"]);
const MAX_OUTPUT = 64 * 1024;

const record = (input: unknown): Record<string, unknown> =>
  input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};

const clip = (text: string) =>
  text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (${text.length - MAX_OUTPUT} more characters)` : text;

function filePathOf(input: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file_path", "filePath", "notebook_path"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** Added/removed line counts between two texts (multiset difference of lines). */
export function lineChanges(before: string, after: string): { additions: number; deletions: number } {
  const count = new Map<string, number>();
  const split = (text: string) => (text === "" ? [] : text.split("\n"));
  for (const line of split(before)) count.set(line, (count.get(line) ?? 0) + 1);
  let additions = 0;
  for (const line of split(after)) {
    const left = count.get(line) ?? 0;
    if (left > 0) count.set(line, left - 1);
    else additions += 1;
  }
  let deletions = 0;
  for (const left of count.values()) deletions += left;
  return { additions, deletions };
}

/** The type-specific fields of a tool's turn item when the call starts. */
export function startedToolFields(name: string, input: unknown): Json {
  const args = record(input);
  if (COMMAND_TOOLS.has(name)) {
    const command = args.command ?? args.cmd ?? args.script;
    return { type: "command_execution", input: typeof command === "string" ? command : JSON.stringify(input) };
  }
  if (FILE_TOOLS.has(name)) {
    const fileName = filePathOf(args);
    if (fileName) {
      return {
        type: "file_change",
        fileName,
        ...(typeof args.old_string === "string" ? { oldStr: args.old_string } : {}),
        ...(typeof args.new_string === "string" ? { newStr: args.new_string } : {}),
      };
    }
  }
  if (name === "web_search" && typeof args.query === "string") {
    return { type: "web_search", patterns: [args.query] };
  }
  // openseek's own `mcp` tool names the server and tool in its input; show it as Codex does.
  if (name === "mcp" && typeof args.server === "string" && typeof args.tool === "string") {
    return { type: "dynamic_tool", toolName: `${args.server}.${args.tool}`, input: (args.args as Json | undefined) ?? {} };
  }
  return { type: "dynamic_tool", toolName: name, input: input ?? null };
}

/** Fields to merge when the call finishes. */
export function finishedToolFields(item: Json, outcome: ToolOutcome): Json {
  const failed = outcome.kind === "error";
  const text = outcome.kind === "text" ? outcome.text : outcome.kind === "error" ? outcome.message : "";
  switch (item.type) {
    case "command_execution": {
      const exit = /exit(?:ed with)? code[:\s]+(-?\d+)/i.exec(text);
      return {
        output: clip(text),
        ...(failed ? { outputIndicatesFailure: true } : {}),
        ...(exit ? { exitCode: Number.parseInt(exit[1]!, 10) } : {}),
      };
    }
    case "file_change":
      if (outcome.kind === "diff") {
        return { ...lineChanges(outcome.before, outcome.after), oldStr: outcome.before, newStr: outcome.after };
      }
      return failed ? { diffStr: text } : {};
    case "web_search":
      return {};
    default:
      return {
        output:
          outcome.kind === "diff"
            ? { path: outcome.path, ...lineChanges(outcome.before, outcome.after) }
            : clip(typeof item.toolName === "string" && item.toolName.includes(".") ? mcpResultText(text) : text),
      };
  }
}

/**
 * openseek's `mcp` tool prefixes a result with `[server.tool]` (or `[server.tool error]`); the
 * client reads a tool's structured result (an HTML render, a thread id) from the JSON after it.
 */
function mcpResultText(text: string): string {
  const match = /^\[[^\]\n]+\]\n/.exec(text);
  return match ? text.slice(match[0].length) : text;
}
