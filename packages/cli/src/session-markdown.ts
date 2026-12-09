// Render a transcript as Markdown for /export, /share and /copy all.

import { summarizeArgs, summarizeResult, type TranscriptMessage } from "@openseek/tui";

export interface MarkdownOptions {
  title: string;
  id: string;
  provider: string;
  model: string;
  /** Include thinking blocks (follows the /thinking toggle). */
  thinking: boolean;
  /** Include tool calls and results (follows the /details toggle). */
  details: boolean;
}

export function sessionToMarkdown(rows: readonly TranscriptMessage[], opts: MarkdownOptions): string {
  const out: string[] = [
    `# ${opts.title}`,
    "",
    `- Session: \`${opts.id}\``,
    `- Model: ${opts.provider}/${opts.model}`,
    "",
  ];
  for (const row of rows) {
    switch (row.kind) {
      case "user":
        out.push("## User", "", row.text, "");
        break;
      case "assistant-text":
        out.push("## Assistant", "", row.text, "");
        break;
      case "assistant-thinking":
        if (opts.thinking) out.push("<details><summary>Thinking</summary>", "", row.text, "", "</details>", "");
        break;
      case "tool-call":
        if (opts.details) out.push(`**Tool:** \`${row.toolName}(${summarizeArgs(row.args)})\``, "");
        break;
      case "tool-result":
        if (opts.details) out.push("```", summarizeResult(row.result), "```", "");
        break;
      case "error":
        out.push(`> Error: ${row.text}`, "");
        break;
      case "cancelled":
        out.push("> Turn cancelled", "");
        break;
      case "system":
        break;
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}
