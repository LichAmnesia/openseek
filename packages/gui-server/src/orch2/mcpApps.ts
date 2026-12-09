// MCP Apps (upstream apps/server/src/mcpApps @962ed9cb): a tool whose definition names a ui://
// document renders that document in the timeline. When such a tool call finishes, its document
// is read from the server and stored as a thread attachment, and the item's output carries the
// app reference. The app then calls its server's tools, reads its resources, and leaves notes
// for the model through mcpApps.*; the GUI talks to the server itself, over its own connection.
import {
  injectMcpAppCsp,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  MCP_APP_OUTPUT_KEY,
  MCP_APP_RESOURCE_SCHEME,
  claudeMcpToolName,
  mcpAppToolCallableByApp,
  mcpAppToolResourceUri,
  readMcpAppCsp,
  readMcpAppPermissions,
  type McpAppReference,
} from "@openseek-gui/shared/mcpApp";
import { mcpAppFromToolItem } from "@openseek-gui/shared/toolOutput";
import { McpAppRequestError } from "@openseek-gui/contracts";

import type { NativeMcpServer } from "../../../cli/src/agent/native/types.ts";
import { McpConnectionPool } from "./mcpClient.ts";
import type { Json } from "./store.ts";

export const MCP_APP_MODEL_CONTEXT_MAX_BYTES = 16 * 1024;
const TOOL_LIST_TTL_MS = 60_000;
const CAPTURE_TIMEOUT_MS = 15_000;

type Tool = { name: string; annotations?: unknown; _meta?: unknown } & Record<string, unknown>;

export interface McpAppContextEntry {
  readonly server: string;
  readonly tool: string;
  readonly text: string;
  readonly updatedAt: string;
}

export interface McpAppsOptions {
  /** The MCP servers a thread's agents get, secrets filled in. */
  serversFor: (threadId: string) => NativeMcpServer[];
  /** A thread's item by id, or null. */
  itemOf: (threadId: string, itemId: string) => Json | null;
  /** A fork's parent, or null. */
  parentOf: (threadId: string) => string | null;
  /** Stores an app document for a thread; returns its attachment id (ending in `-html`). */
  saveHtml: (threadId: string, html: string) => string;
  /** Replaces (or, with null, removes) an app's note on a thread. */
  setContext: (threadId: string, itemId: string, entry: McpAppContextEntry | null) => void;
  pool?: McpConnectionPool;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The server and tool a finished tool row called, as Claude (`mcp__s__t`) or Codex (`s.t`) names it. */
export function mcpToolTarget(
  toolName: string,
  servers: ReadonlyArray<NativeMcpServer>,
): { server: NativeMcpServer; tool: string } | null {
  // The longest server name wins, so `a.b` beats `a` for `a.b.tool`.
  for (const server of [...servers].sort((a, b) => b.name.length - a.name.length)) {
    if (toolName.startsWith(`${server.name}.`)) return { server, tool: toolName.slice(server.name.length + 1) };
    if (toolName.startsWith(claudeMcpToolName(server.name, ""))) {
      return { server, tool: toolName.slice(claudeMcpToolName(server.name, "").length) };
    }
  }
  return null;
}

/** The app document in a resources/read answer: html (null when too large) and its _meta.ui. */
function appDocument(contents: ReadonlyArray<unknown>, uri: string): { html: string | null; meta: unknown } | undefined {
  for (const content of contents) {
    if (!isObject(content)) continue;
    if (content.uri !== undefined && content.uri !== uri) continue;
    const mimeType = typeof content.mimeType === "string" ? content.mimeType : "";
    if (mimeType.replace(/\s+/g, "").toLowerCase() !== MCP_APP_MIME_TYPE) continue;
    const html =
      typeof content.text === "string"
        ? content.text.length > MCP_APP_MAX_HTML_BYTES
          ? null
          : content.text
        : typeof content.blob === "string"
          ? content.blob.length > Math.ceil(MCP_APP_MAX_HTML_BYTES / 3) * 4
            ? null
            : Buffer.from(content.blob, "base64").toString("utf8")
          : undefined;
    if (html === null) return { html: null, meta: undefined };
    if (html === undefined || html.trim() === "") continue;
    return { html, meta: isObject(content._meta) ? content._meta.ui : undefined };
  }
  return undefined;
}

export class McpApps {
  private readonly pool: McpConnectionPool;
  private readonly toolLists = new Map<string, { at: number; tools: Promise<Tool[]> }>();

  constructor(private readonly options: McpAppsOptions) {
    this.pool = options.pool ?? new McpConnectionPool();
  }

  private async tools(server: NativeMcpServer): Promise<Tool[]> {
    const key = JSON.stringify(server);
    const cached = this.toolLists.get(key);
    if (cached && Date.now() - cached.at < TOOL_LIST_TTL_MS) return cached.tools;
    const tools = this.pool.call(server, "tools/list").then((result) =>
      Array.isArray(result.tools) ? (result.tools as Tool[]).filter((tool) => isObject(tool) && typeof tool.name === "string") : [],
    );
    this.toolLists.set(key, { at: Date.now(), tools });
    tools.catch(() => this.toolLists.delete(key));
    return tools;
  }

  /**
   * For a finished tool row: the output that shows it as an app, or null for a plain row.
   * Never throws; a server that cannot be read leaves the row as it is.
   */
  async capture(threadId: string, item: Json): Promise<Json | null> {
    if (item.type !== "dynamic_tool" || item.status !== "completed" || typeof item.toolName !== "string") return null;
    const target = mcpToolTarget(item.toolName, this.options.serversFor(threadId));
    if (!target) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async (): Promise<Json | null> => {
      const tool = (await this.tools(target.server)).find((entry) => entry.name === target.tool);
      const resourceUri = mcpAppToolResourceUri(tool?._meta);
      if (!tool || !resourceUri?.startsWith(MCP_APP_RESOURCE_SCHEME)) return null;
      const read = await this.pool.call(target.server, "resources/read", { uri: resourceUri });
      const document = appDocument(Array.isArray(read.contents) ? read.contents : [], resourceUri);
      if (!document || document.html === null) return null;
      const ui = isObject(document.meta) ? document.meta : {};
      const csp = readMcpAppCsp(ui.csp);
      const html = injectMcpAppCsp(document.html, csp);
      if (new TextEncoder().encode(html).byteLength > MCP_APP_MAX_HTML_BYTES) return null;
      const permissions = readMcpAppPermissions(ui.permissions);
      const reference: McpAppReference = {
        attachmentId: this.options.saveHtml(threadId, html),
        server: target.server.name,
        tool: tool.name,
        resourceUri,
        ...(csp === undefined ? {} : { csp }),
        ...(permissions === undefined ? {} : { permissions }),
        ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
      };
      const text = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      return {
        [MCP_APP_OUTPUT_KEY]: reference,
        result: { content: [{ type: "text", text }] },
      } as Json;
    };
    try {
      return await Promise.race([
        work(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(threadId: string, reason: McpAppRequestError["reason"], cause?: unknown): McpAppRequestError {
    return new McpAppRequestError({ threadId: threadId as never, reason, ...(cause === undefined ? {} : { cause }) });
  }

  private resolveApp(input: { threadId: string; itemId: string }): McpAppReference {
    const item = this.options.itemOf(input.threadId, input.itemId);
    const app =
      item?.type === "dynamic_tool"
        ? mcpAppFromToolItem({ toolName: item.toolName as string | null, output: item.output })
        : undefined;
    if (!app) throw this.fail(input.threadId, "not-an-app");
    return app;
  }

  /** The app's server, as the thread still has it; a removed or disabled server has stopped. */
  private resolve(input: { threadId: string; itemId: string }): { app: McpAppReference; server: NativeMcpServer } {
    const app = this.resolveApp(input);
    const server = this.options.serversFor(input.threadId).find((entry) => entry.name === app.server);
    if (!server) throw this.fail(input.threadId, "session-stopped");
    return { app, server };
  }

  private async request(threadId: string, run: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    try {
      return await run();
    } catch (cause) {
      throw this.fail(threadId, "request-failed", cause instanceof Error ? cause.message : String(cause));
    }
  }

  private async findTool(threadId: string, server: NativeMcpServer, name: string): Promise<Tool | undefined> {
    try {
      return (await this.tools(server)).find((tool) => tool.name === name);
    } catch (cause) {
      throw this.fail(threadId, "request-failed", cause instanceof Error ? cause.message : String(cause));
    }
  }

  async toolInfo(input: { threadId: string; itemId: string; name: string }) {
    const { server } = this.resolve(input);
    const tool = await this.findTool(input.threadId, server, input.name);
    const annotations = isObject(tool?.annotations) ? tool.annotations : {};
    return {
      callable: tool !== undefined && mcpAppToolCallableByApp(tool._meta),
      readOnly: tool !== undefined && annotations.readOnlyHint === true,
      ...(typeof annotations.title === "string" ? { title: annotations.title } : {}),
      ...(tool === undefined ? {} : { tool }),
    };
  }

  async callTool(input: { threadId: string; itemId: string; name: string; arguments: Record<string, unknown> }) {
    const { server } = this.resolve(input);
    // Hidden tools stay hidden: the frame's own check cannot be trusted.
    const tool = await this.findTool(input.threadId, server, input.name);
    if (!tool || !mcpAppToolCallableByApp(tool._meta)) throw this.fail(input.threadId, "tool-not-callable");
    const result = await this.request(input.threadId, () =>
      this.pool.call(server, "tools/call", { name: input.name, arguments: input.arguments }),
    );
    return {
      content: Array.isArray(result.content) ? result.content : [],
      ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      ...(typeof result.isError === "boolean" ? { isError: result.isError } : {}),
      ...(result._meta === undefined ? {} : { _meta: result._meta }),
    };
  }

  async readResource(input: { threadId: string; itemId: string; uri: string }) {
    const { server } = this.resolve(input);
    const result = await this.request(input.threadId, () => this.pool.call(server, "resources/read", { uri: input.uri }));
    return { contents: Array.isArray(result.contents) ? result.contents : [] };
  }

  async updateModelContext(input: {
    threadId: string;
    itemId: string;
    conversationThreadId: string;
    content?: ReadonlyArray<unknown>;
    structuredContent?: Record<string, unknown>;
  }): Promise<void> {
    const app = this.resolveApp(input);
    // Notes go only to the app's own thread or a fork of it.
    let current: string | null = input.conversationThreadId;
    const seen = new Set<string>();
    while (current !== null && current !== input.threadId && !seen.has(current)) {
      seen.add(current);
      current = this.options.parentOf(current);
    }
    if (current !== input.threadId) throw this.fail(input.threadId, "not-an-app");
    const texts: string[] = [];
    for (const block of input.content ?? []) {
      if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") {
        throw this.fail(input.threadId, "unsupported-content");
      }
      texts.push(block.text);
    }
    if (input.structuredContent !== undefined) texts.push(JSON.stringify(input.structuredContent));
    const text = texts.join("\n");
    if (new TextEncoder().encode(text).byteLength > MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
      throw this.fail(input.threadId, "request-failed", "Model context is too large.");
    }
    this.options.setContext(
      input.conversationThreadId,
      input.itemId,
      text.trim() === "" ? null : { server: app.server, tool: app.tool, text, updatedAt: new Date().toISOString() },
    );
  }

  close(): void {
    this.pool.closeAll();
  }
}

/** A thread's app notes as the text ahead of a turn; empty when there are none. */
export function mcpAppContextText(entries: Readonly<Record<string, McpAppContextEntry>> | undefined): string {
  const blocks = Object.entries(entries ?? {})
    .sort(([, a], [, b]) => a.updatedAt.localeCompare(b.updatedAt))
    .map(
      ([itemId, entry]) =>
        `<app_context key="mcp_app_${itemId.replace(/[^\w.-]/g, "_")}" updated="${entry.updatedAt}">\n${entry.text}\n</app_context>`,
    );
  return blocks.join("\n");
}
