// A small MCP client for the GUI's own requests to a thread's MCP servers (MCP Apps: reading an
// app's ui:// document, the tools an app calls). It speaks stdio and streamable HTTP, keeps the
// raw results (structuredContent, _meta), and announces the MCP Apps extension so servers show
// their app tools. One connection per server config, closed after a while unused.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@openseek-gui/shared/mcpApp";

import type {
  McpClientHandle,
  McpContentBlock,
  McpReadResourceResult,
  McpResource,
  McpRouter,
  McpServerConfig,
  McpToolDef,
} from "@openseek/mcp";

import type { NativeMcpServer } from "../../../cli/src/agent/native/types.ts";

export interface McpConnection {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export type McpConnect = (server: NativeMcpServer) => Promise<McpConnection>;

const PROTOCOL_VERSION = "2025-06-18";
const CALL_TIMEOUT_MS = 30_000;
// A tool may wait on the user (a secret card, an approval) or on other work (thread waits), so
// it gets as long as a secret card stays open; the run's own Stop still ends it.
const TOOL_CALL_TIMEOUT_MS = 11 * 60_000;
const IDLE_CLOSE_MS = 5 * 60_000;

const INITIALIZE = {
  protocolVersion: PROTOCOL_VERSION,
  capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
  clientInfo: { name: "openseek-gui", version: "1" },
};

type Pending = { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void };

function settle(pending: Map<number, Pending>, message: Record<string, unknown>): void {
  if (typeof message.id !== "number") return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  const error = message.error as { message?: unknown } | undefined;
  if (error) waiter.reject(new Error(String(error.message ?? "MCP request failed")));
  else waiter.resolve((message.result as Record<string, unknown> | undefined) ?? {});
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} timed out`)),
        what === "tools/call" ? TOOL_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function connectStdio(server: Extract<NativeMcpServer["transport"], { type: "stdio" }>): Promise<McpConnection> {
  const child = spawn(server.command, server.args, {
    env: { ...process.env, ...server.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map<number, Pending>();
  let next = 1;
  let buffer = "";
  let closed = false;
  const fail = (error: Error) => {
    closed = true;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("error", fail);
  child.on("exit", () => fail(new Error("MCP server exited")));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line) continue;
      try {
        settle(pending, JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Servers may log to stdout; such lines are not ours.
      }
    }
  });
  const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call = (method: string, params?: Record<string, unknown>) => {
    if (closed) return Promise.reject(new Error("MCP server is not running"));
    const id = next++;
    const result = new Promise<Record<string, unknown>>((resolve, reject) => pending.set(id, { resolve, reject }));
    send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    return withTimeout(result, method).finally(() => pending.delete(id));
  };
  const connection: McpConnection = {
    call,
    close: () => {
      closed = true;
      child.kill();
    },
  };
  try {
    await call("initialize", INITIALIZE);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (error) {
    connection.close();
    throw error;
  }
  return connection;
}

/** The JSON-RPC answer with `id` in a response body: plain JSON, or an SSE stream of them. */
async function answerIn(response: Response, id: number): Promise<Record<string, unknown>> {
  const type = response.headers.get("content-type") ?? "";
  const messages: Array<Record<string, unknown>> = [];
  if (type.includes("text/event-stream")) {
    const text = await response.text();
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) messages.push(JSON.parse(data) as Record<string, unknown>);
    }
  } else {
    const body = (await response.json()) as unknown;
    messages.push(...((Array.isArray(body) ? body : [body]) as Array<Record<string, unknown>>));
  }
  const pending = new Map<number, Pending>();
  const result = new Promise<Record<string, unknown>>((resolve, reject) => pending.set(id, { resolve, reject }));
  for (const message of messages) settle(pending, message);
  if (pending.has(id)) throw new Error("MCP server sent no answer");
  return result;
}

async function connectHttp(server: Extract<NativeMcpServer["transport"], { type: "http" }>): Promise<McpConnection> {
  let session: string | null = null;
  let next = 1;
  const post = (message: Record<string, unknown>) =>
    fetch(server.url, {
      method: "POST",
      redirect: "error",
      headers: {
        ...server.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(message),
      // Bun's own fetch timeout would cut a tool call that waits on the user.
      timeout: false,
    } as RequestInit);
  const call = async (method: string, params?: Record<string, unknown>) => {
    const id = next++;
    const response = await withTimeout(post({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }), method);
    if (!response.ok) throw new Error(`MCP server answered HTTP ${response.status}`);
    session = response.headers.get("mcp-session-id") ?? session;
    return withTimeout(answerIn(response, id), method);
  };
  await call("initialize", INITIALIZE);
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined);
  return {
    call,
    close: () => {
      if (!session) return;
      void fetch(server.url, {
        method: "DELETE",
        headers: { ...server.headers, "mcp-session-id": session },
      }).catch(() => undefined);
    },
  };
}

export const connectMcpServer: McpConnect = (server) =>
  server.transport.type === "stdio" ? connectStdio(server.transport) : connectHttp(server.transport);

/** Connections by server config; a changed config is a new connection. */
export class McpConnectionPool {
  private readonly open = new Map<string, { connection: Promise<McpConnection>; timer?: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly connect: McpConnect = connectMcpServer,
    private readonly idleMs = IDLE_CLOSE_MS,
  ) {}

  private key(server: NativeMcpServer): string {
    return createHash("sha256").update(JSON.stringify(server)).digest("hex");
  }

  async call(server: NativeMcpServer, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = this.key(server);
    let entry = this.open.get(key);
    if (!entry) {
      entry = { connection: this.connect(server) };
      this.open.set(key, entry);
    }
    if (entry.timer) clearTimeout(entry.timer);
    const current = entry;
    current.timer = setTimeout(() => this.drop(key, current), this.idleMs);
    current.timer.unref?.();
    try {
      return await (await current.connection).call(method, params);
    } catch (error) {
      // A broken connection is reopened on the next request.
      this.drop(key, current);
      throw error;
    }
  }

  private drop(key: string, entry: { connection: Promise<McpConnection>; timer?: ReturnType<typeof setTimeout> }): void {
    if (this.open.get(key) !== entry) return;
    this.open.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    void entry.connection.then((connection) => connection.close(), () => undefined);
  }

  closeAll(): void {
    for (const [key, entry] of this.open) this.drop(key, entry);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * openseek's MCP router over the pool, for the default agent's `mcp` tools: the thread's
 * servers from Settings → Tools, each reached through the GUI's own connection.
 */
export function poolRouter(pool: McpConnectionPool, servers: ReadonlyArray<NativeMcpServer>): McpRouter {
  const config = (server: NativeMcpServer): McpServerConfig =>
    server.transport.type === "stdio"
      ? { name: server.name, transport: "stdio", command: server.transport.command, args: server.transport.args }
      : { name: server.name, transport: "sse", url: server.transport.url };
  const handle = (server: NativeMcpServer): McpClientHandle => ({
    server: config(server),
    async listTools() {
      const result = await pool.call(server, "tools/list");
      return Array.isArray(result.tools) ? (result.tools as McpToolDef[]) : [];
    },
    async callTool(name, args) {
      const result = await pool.call(server, "tools/call", { name, arguments: args ?? {} });
      return {
        content: Array.isArray(result.content) ? (result.content as McpContentBlock[]) : [],
        isError: result.isError === true,
      };
    },
    async listResources() {
      const result = await pool.call(server, "resources/list");
      return Array.isArray(result.resources) ? (result.resources as McpResource[]) : [];
    },
    async readResource(uri) {
      const result = await pool.call(server, "resources/read", { uri });
      return { contents: Array.isArray(result.contents) ? (result.contents as McpReadResourceResult["contents"]) : [] };
    },
    close: async () => undefined,
  });
  const handles = new Map(servers.map((server) => [server.name, handle(server)]));
  return {
    connect: async () => handles,
    get: (name) => handles.get(name),
    list: () => [...handles.values()],
    configs: () => servers.map(config),
    close: async () => undefined,
  };
}

/**
 * The `mcp` tool's servers and tools, as the agent reads them ahead of a turn; servers that
 * do not answer in time are left out. Empty with no servers.
 */
export async function mcpToolCatalog(
  pool: McpConnectionPool,
  servers: ReadonlyArray<NativeMcpServer>,
  timeoutMs = 5_000,
): Promise<string> {
  const lines = await Promise.all(
    servers.map(async (server) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          pool.call(server, "tools/list"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
          }),
        ]);
        const tools = Array.isArray(result.tools) ? result.tools.filter(isRecord) : [];
        return tools
          // App-only tools are for the app's frame, not the model.
          .filter((tool) => {
            const ui = isRecord(tool._meta) && isRecord(tool._meta.ui) ? tool._meta.ui : undefined;
            return !Array.isArray(ui?.visibility) || ui.visibility.includes("model");
          })
          .map((tool) => {
            const description = typeof tool.description === "string" ? tool.description.split("\n")[0]!.slice(0, 200) : "";
            return `- server "${server.name}", tool "${String(tool.name)}"${description ? `: ${description}` : ""}`;
          });
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const all = lines.flat();
  return all.length === 0
    ? ""
    : `<mcp_tools>\nCall these with the \`mcp\` tool (server, tool, args):\n${all.join("\n")}\n</mcp_tools>`;
}
