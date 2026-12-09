// Pure mappings between OpenSeek tool calls / results and ACP v1 shapes.

import { resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { McpServerConfig } from "@openseek/mcp";
import type { ToolResult } from "@openseek/tool";

const KINDS: Record<string, acp.ToolKind> = {
  read: "read",
  glob: "search",
  grep: "search",
  lsp: "search",
  tool_search: "search",
  discover_skills: "search",
  edit: "edit",
  write: "edit",
  apply_patch: "edit",
  notebook_edit: "edit",
  bash: "execute",
  powershell: "execute",
  repl: "execute",
  monitor: "execute",
  web_fetch: "fetch",
  web_search: "fetch",
  web_browser: "fetch",
  todo_write: "think",
  brief: "think",
};

export function toolKind(name: string): acp.ToolKind {
  return KINDS[name] ?? "other";
}

function str(input: unknown, ...keys: string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

/** A short human title for a tool call, like "Read src/a.ts" or "Run `npm test`". */
export function toolTitle(name: string, input: unknown): string {
  const path = str(input, "path", "file_path", "filePath", "notebook_path");
  const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  switch (name) {
    case "read":
      return path ? `Read ${path}` : "Read";
    case "write":
      return path ? `Write ${path}` : "Write";
    case "edit":
    case "notebook_edit":
      return path ? `Edit ${path}` : "Edit";
    case "apply_patch":
      return "Apply patch";
    case "bash":
    case "powershell": {
      const cmd = str(input, "command", "cmd");
      return cmd ? `Run \`${clip(cmd.replace(/\s+/g, " "))}\`` : "Run command";
    }
    case "grep": {
      const p = str(input, "pattern", "query");
      return p ? `Search for ${clip(p, 60)}` : "Search";
    }
    case "glob": {
      const p = str(input, "pattern");
      return p ? `Find ${clip(p, 60)}` : "Find files";
    }
    case "web_fetch": {
      const u = str(input, "url");
      return u ? `Fetch ${clip(u)}` : "Fetch";
    }
    case "web_search": {
      const q = str(input, "query");
      return q ? `Search the web for ${clip(q, 60)}` : "Search the web";
    }
    case "mcp": {
      const server = str(input, "server");
      const t = str(input, "tool");
      return server && t ? `MCP ${server}.${t}` : "MCP";
    }
    case "web_browser": {
      const op = str(input, "op");
      const u = str(input, "url");
      return `Browser ${op ?? ""}${u ? ` ${clip(u)}` : ""}`.trim();
    }
    default:
      return name;
  }
}

/**
 * What "always allow" remembers: the tool, or for MCP the exact server and tool (allowing one harmless MCP call
 * must not allow every other server's tools).
 */
export function approvalKey(name: string, input: unknown): string {
  if (name !== "mcp") return name;
  return `mcp:${str(input, "server") ?? "?"}.${str(input, "tool") ?? "?"}`;
}

/** File locations a tool touches, for "follow along" in the client: absolute paths, 1-based lines. */
export function toolLocations(name: string, input: unknown, cwd: string): acp.ToolCallLocation[] {
  const path = str(input, "path", "file_path", "filePath", "notebook_path");
  if (!path) return [];
  const o =
    input && typeof input === "object" ? (input as { offset?: unknown; line?: unknown }) : {};
  // read's offset is 0-based; an explicit line is already 1-based
  const line =
    typeof o.line === "number"
      ? o.line
      : name === "read" && typeof o.offset === "number"
        ? o.offset + 1
        : undefined;
  return [{ path: resolve(cwd, path), ...(typeof line === "number" && line > 0 ? { line } : {}) }];
}

const MAX_RESULT = 40_000;

/** Tool result → ACP tool call content + final status. */
export function toolResultContent(
  result: ToolResult,
  cwd: string,
): { status: "completed" | "failed"; content: acp.ToolCallContent[] } {
  if (result.kind === "error") {
    return {
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: result.message.slice(0, MAX_RESULT) } },
      ],
    };
  }
  if (result.kind === "diff") {
    // ACP: oldText is null for a file that did not exist before
    const oldText = result.before === "" ? null : result.before;
    return {
      status: "completed",
      content: [{ type: "diff", path: resolve(cwd, result.path), oldText, newText: result.after }],
    };
  }
  const text =
    result.text.length > MAX_RESULT
      ? `${result.text.slice(0, MAX_RESULT)}\n… (${result.text.length - MAX_RESULT} more characters)`
      : result.text;
  return { status: "completed", content: [{ type: "content", content: { type: "text", text } }] };
}

/** ACP prompt content → the text OpenSeek sends as the user turn. Embedded resources are inlined; links are named. */
export function promptText(blocks: acp.ContentBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "text":
        parts.push(b.text);
        break;
      case "resource_link":
        parts.push(`[${b.name ?? b.uri}](${b.uri})`);
        break;
      case "resource": {
        const r = b.resource as { uri: string; text?: string };
        if (typeof r.text === "string") {
          // a fence longer than any backtick run in the file, so file content cannot close it
          const longest = Math.max(2, ...[...r.text.matchAll(/`+/g)].map((m) => m[0].length));
          const fence = "`".repeat(longest + 1);
          parts.push(`File ${JSON.stringify(r.uri)}:\n${fence}\n${r.text}\n${fence}`);
        } else parts.push(`[binary resource ${JSON.stringify(r.uri)} omitted]`);
        break;
      }
      default:
        parts.push(`[${b.type} content is not supported by OpenSeek and was omitted]`);
    }
  }
  return parts.join("\n\n");
}

/** todo_write input ({todos: [{id, text, status: pending|in_progress|done}]}) → ACP plan entries. */
export function planEntries(input: unknown): acp.PlanEntry[] | null {
  const todos =
    input && typeof input === "object" ? (input as { todos?: unknown }).todos : undefined;
  if (!Array.isArray(todos)) return null;
  const entries: acp.PlanEntry[] = [];
  for (const t of todos) {
    if (!t || typeof t !== "object") continue;
    const o = t as Record<string, unknown>;
    const content = [o.text, o.content, o.title].find(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    if (!content) continue;
    const st = o.status;
    const status: acp.PlanEntryStatus =
      st === "done" || st === "completed"
        ? "completed"
        : st === "in_progress"
          ? "in_progress"
          : "pending";
    const p = o.priority;
    const priority: acp.PlanEntryPriority = p === "high" || p === "low" ? p : "medium";
    entries.push({ content, status, priority });
  }
  return entries;
}

/** ACP MCP server descriptions → OpenSeek MCP configs (stdio and SSE; OpenSeek has no streamable-HTTP client). */
export function mcpConfigsFromAcp(servers: acp.McpServer[]): {
  configs: McpServerConfig[];
  skipped: string[];
} {
  const configs: McpServerConfig[] = [];
  const skipped: string[] = [];
  for (const s of servers) {
    if ("type" in s && s.type === "http") {
      skipped.push(`${s.name} (http)`);
    } else if ("type" in s && s.type === "sse") {
      configs.push({ name: s.name, transport: "sse", url: s.url });
    } else {
      const st = s as acp.McpServerStdio;
      configs.push({
        name: st.name,
        transport: "stdio",
        command: st.command,
        args: st.args ?? [],
        env: Object.fromEntries((st.env ?? []).map((e) => [e.name, e.value])),
      });
    }
  }
  return { configs, skipped };
}

/**
 * One session's MCP servers: the workspace's openseek config plus the client's servers (the client wins on a name
 * clash), all started in the session cwd as ACP requires.
 */
export function sessionMcpConfigs(
  cwd: string,
  client: McpServerConfig[],
  workspace: McpServerConfig[],
): McpServerConfig[] {
  const names = new Set(client.map((c) => c.name));
  return [...workspace.filter((c) => !names.has(c.name)), ...client].map((c) => ({ ...c, cwd }));
}
