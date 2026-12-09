// The built-in MCP server at /mcp (upstream apps/server/src/mcp/McpHttpServer.ts @962ed9cb): the
// tools OpenSeek gives the agents of its own threads, such as the browser preview and devices.
// Streamable HTTP with JSON responses only; each thread's agents get their own bearer token, and a
// token reaches only its thread's tabs and devices.
import { createHash, randomBytes } from "node:crypto";

import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

export const MCP_PATH = "/mcp";
export const MCP_SERVER_NAME = "openseek";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** What a tool needs; Settings can turn some off per call (upstream McpInvocationContext). */
export type McpCapability = "preview" | "device" | "orchestration" | "worktree" | "pull-requests" | "issues";

/** Calls one of this environment's RPC methods in process, as a client's request would. */
export type RpcCall = <T = unknown>(method: string, payload: unknown, signal?: AbortSignal) => Promise<T>;

/** An agent signed in over MCP OAuth rather than one of this environment's threads. */
export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  /** Another environment's link to this one. */
  readonly linked: boolean;
  readonly linkExpiresAt?: string;
  /** A request's own cap (`T3-Mode-Limit`), never wider than `access`. */
  readonly narrowedTo?: { readonly runtimeMode: string; readonly interactionMode: string };
  /** The linking environment's thread a request is made for (`T3-Sender-Thread`). */
  readonly senderThread?: { readonly environmentId: string; readonly threadId: string; readonly title: string };
}

export interface McpCaller {
  /** The calling thread; `client:<sessionId>` for an outside client, which has none. */
  readonly threadId: string;
  readonly client?: McpClientCaller;
}

/** What an outside client may use: never a thread's browser or devices (upstream McpOAuth). */
const CLIENT_CAPABILITIES: ReadonlySet<McpCapability> = new Set(["orchestration", "worktree", "pull-requests"]);
export const MODE_LIMIT_HEADER = "t3-mode-limit";
export const SENDER_THREAD_HEADER = "t3-sender-thread";
export const LINK_EXPIRES_AT_HEADER = "t3-link-expires-at";
/**
 * Tools that act as the calling thread itself, which an outside client has none of (upstream
 * outside-agents.md): it launches and follows threads with openseek_thread_* instead.
 */
const THREAD_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "task_status",
  "task_cancel",
  "create_threads",
  "request_secret",
  "html_render",
  "html_preview",
  "send_to_user",
  "openseek_submit_output",
  "openseek_background_wait",
  "openseek_workflow_stop",
  "openseek_worktree_handoff",
]);

/** An outside client reaches only client capabilities, and a read-only one only read-only tools. */
const clientMay = (tool: McpToolDefinition, caller: McpCaller) =>
  caller.client === undefined ||
  (CLIENT_CAPABILITIES.has(tool.capability) &&
    !THREAD_ONLY_TOOLS.has(tool.name) &&
    (caller.client.access !== "read-only" || tool.annotations.readOnlyHint === true));
const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const INTERACTION_MODES = new Set(["default", "plan"]);

export interface McpContent {
  readonly type: "text" | "image";
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

/** What a handler returns: structured data, and optional extra content such as an image. */
export interface McpToolOutput {
  readonly structured: Record<string, unknown>;
  readonly content?: ReadonlyArray<McpContent>;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  // biome-ignore lint/suspicious/noExplicitAny: each tool decodes its own input schema.
  readonly parameters: Schema.Codec<any, any>;
  readonly annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  readonly capability: McpCapability;
  readonly handler: (input: never, caller: McpCaller) => Promise<McpToolOutput>;
}

/** A failure an agent reads as the tool's error text. */
export class McpToolError extends Error {}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Bearer tokens for threads' agents. A thread keeps its token while this server runs. */
export class McpTokens {
  private readonly byThread = new Map<string, string>();
  private readonly byHash = new Map<string, string>();

  issue(threadId: string): string {
    const existing = this.byThread.get(threadId);
    if (existing) return existing;
    const token = randomBytes(32).toString("base64url");
    this.byThread.set(threadId, token);
    this.byHash.set(sha256(token), threadId);
    return token;
  }

  resolve(token: string): McpCaller | null {
    const threadId = this.byHash.get(sha256(token));
    return threadId === undefined ? null : { threadId };
  }

  revokeThread(threadId: string): void {
    const token = this.byThread.get(threadId);
    if (!token) return;
    this.byThread.delete(threadId);
    this.byHash.delete(sha256(token));
  }
}

export interface McpServerOptions {
  readonly tokens: McpTokens;
  readonly tools: ReadonlyArray<McpToolDefinition>;
  /** Whether a capability is on for a thread now (Settings can turn one off between calls). */
  readonly enabled: (capability: McpCapability, caller: McpCaller) => boolean;
  readonly version: string;
  /** An outside agent's OAuth bearer token (auth/mcpOAuth.ts), or null. */
  readonly authenticateClient?: (token: string) => {
    readonly sessionId: string;
    readonly label: string;
    readonly access: McpClientCaller["access"];
    readonly peerLink: boolean;
    readonly linkExpiresAt?: string;
  } | null;
  /** Runs a tool in the linked environment its `environmentId` names (peer/peerForwarding.ts). */
  readonly forward?: {
    remoteTarget(environmentId: unknown): string | undefined;
    call(tool: McpToolDefinition, target: string, args: Record<string, unknown>, caller: McpCaller): Promise<McpToolOutput>;
  };
}

/** Whether a tool's parameters take `environmentId`, so it can run in a linked environment. */
export function takesEnvironmentId(tool: McpToolDefinition): boolean {
  // These act as the calling thread, which is here (upstream McpToolAccess.routed).
  if (THREAD_ONLY_TOOLS.has(tool.name) || tool.name === "openseek_thread_handoff") return false;
  const fields = (tool.parameters as unknown as { fields?: Record<string, unknown> }).fields;
  return fields !== undefined && "environmentId" in fields;
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

const rpcError = (id: JsonRpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

function jsonSchemaOf(tool: McpToolDefinition): Record<string, unknown> {
  const schema = Tool.getJsonSchemaFromSchema(tool.parameters as never) as Record<string, unknown>;
  // Some providers drop every tool of a server when one input is not a plain object schema.
  return schema.type === "object" ? schema : { type: "object", properties: {}, ...schema };
}

function errorText(cause: unknown): string {
  if (cause instanceof McpToolError) return cause.message;
  if (cause && typeof cause === "object" && "_tag" in cause) {
    const message = (cause as { message?: unknown }).message;
    const reason = (cause as { reason?: unknown }).reason;
    return typeof message === "string" && message !== ""
      ? message
      : typeof reason === "string"
        ? reason
        : String((cause as { _tag: unknown })._tag);
  }
  return cause instanceof Error ? cause.message : String(cause);
}

export function mcpServer(options: McpServerOptions) {
  const byName = new Map(options.tools.map((tool) => [tool.name, tool]));
  const schemas = new Map<string, Record<string, unknown>>();
  const inputSchema = (tool: McpToolDefinition) => {
    let schema = schemas.get(tool.name);
    if (!schema) {
      schema = jsonSchemaOf(tool);
      schemas.set(tool.name, schema);
    }
    return schema;
  };

  const allowed = (tool: McpToolDefinition, caller: McpCaller) =>
    clientMay(tool, caller) && options.enabled(tool.capability, caller);

  const listTools = (caller: McpCaller) =>
    options.tools
      .filter((tool) => allowed(tool, caller))
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: inputSchema(tool),
        annotations: { title: tool.title, ...tool.annotations },
      }));

  async function callTool(params: Record<string, unknown>, caller: McpCaller) {
    const name = String(params.name ?? "");
    // A T3 Code environment linked to this one calls the upstream `t3_*` names.
    const tool = byName.get(name) ?? (name.startsWith("t3_") ? byName.get(`openseek_${name.slice(3)}`) : undefined);
    if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    if (!clientMay(tool, caller)) {
      const why =
        CLIENT_CAPABILITIES.has(tool.capability) && !THREAD_ONLY_TOOLS.has(tool.name)
          ? "this sign-in is read only"
          : "it works only for agents running inside OpenSeek; launch and follow a thread with openseek_thread_launch and openseek_thread_wait";
      return { content: [{ type: "text", text: `${tool.title} is not available: ${why}.` }], isError: true };
    }
    if (!options.enabled(tool.capability, caller)) {
      const where =
        tool.capability === "device"
          ? "Settings > Devices (Use devices and Agents can use devices)"
          : "Settings > Browser (Agent browser access)";
      return {
        content: [
          {
            type: "text",
            text: `${tool.title} is turned off for this environment. Ask the user to turn it on in ${where}.`,
          },
        ],
        isError: true,
      };
    }
    let input: unknown;
    try {
      input = Schema.decodeUnknownSync(tool.parameters as never)(params.arguments ?? {});
    } catch (cause) {
      return {
        content: [{ type: "text", text: `Invalid arguments for ${name}: ${errorText(cause)}` }],
        isError: true,
      };
    }
    try {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const target = options.forward && takesEnvironmentId(tool) ? options.forward.remoteTarget(args.environmentId) : undefined;
      const output =
        target !== undefined && options.forward
          ? await options.forward.call(tool, target, args, caller)
          : await tool.handler(input as never, caller);
      return {
        content: [
          { type: "text", text: JSON.stringify(output.structured) },
          ...(output.content ?? []),
        ],
        structuredContent: output.structured,
        isError: false,
      };
    } catch (cause) {
      return { content: [{ type: "text", text: errorText(cause) }], isError: true };
    }
  }

  async function handle(message: JsonRpcRequest, caller: McpCaller): Promise<unknown | null> {
    if (message.id === undefined || message.id === null) return null; // a notification
    switch (message.method) {
      case "initialize": {
        const asked = String(message.params?.protocolVersion ?? "");
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: MCP_SERVER_NAME, title: "OpenSeek", version: options.version },
            instructions:
              caller.client === undefined
                ? "OpenSeek's own tools for this thread: other threads, messages and worktrees (openseek_thread_*, openseek_worktree_*), delegation and scheduled tasks (delegate_task, schedule_task), projects and settings (openseek_project_*, openseek_environment_*), pull requests and issues, inline HTML (html_render), the browser preview the user sees in the right panel (preview_*), and simulators and emulators in the Device panel (device_*). Use tool_search to find one by what it does."
                : `OpenSeek on this machine, signed in as ${caller.client.label}: its projects and threads (openseek_thread_*, openseek_project_*), pull requests and worktrees, up to the access this sign-in was approved for (${caller.client.access}).`,
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id: message.id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id: message.id, result: { tools: listTools(caller) } };
      case "tools/call":
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: await callTool(message.params ?? {}, caller),
        };
      case "resources/list":
        return { jsonrpc: "2.0", id: message.id, result: { resources: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id: message.id, result: { prompts: [] } };
      default:
        return rpcError(message.id, -32601, `Method not found: ${message.method}`);
    }
  }

  /** The /mcp route; null for other paths. */
  async function route(request: Request, pathname: string): Promise<Response | null> {
    if (pathname !== MCP_PATH) return null;
    const auth = request.headers.get("authorization") ?? "";
    const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    let caller: McpCaller | null = token ? options.tokens.resolve(token) : null;
    let extraHeaders: Record<string, string> = {};
    if (!caller && token && options.authenticateClient) {
      const session = options.authenticateClient(token);
      if (session) {
        const { peerLink, ...rest } = session;
        const client = { ...rest, linked: peerLink };
        const limit = request.headers.get(MODE_LIMIT_HEADER);
        let narrowedTo: McpClientCaller["narrowedTo"];
        if (limit !== null) {
          const [runtimeMode, interactionMode, ...rest] = limit.trim().split("/");
          if (rest.length > 0 || !RUNTIME_MODES.has(runtimeMode ?? "") || !INTERACTION_MODES.has(interactionMode ?? "")) {
            return json(
              { error: "invalid_mode_limit", message: "T3-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default." },
              400,
            );
          }
          narrowedTo = { runtimeMode: runtimeMode!, interactionMode: interactionMode! };
        }
        const senderThread = client.linked ? parseSenderThread(request.headers.get(SENDER_THREAD_HEADER)) : undefined;
        caller = {
          threadId: `client:${client.sessionId}`,
          client: { ...client, ...(narrowedTo ? { narrowedTo } : {}), ...(senderThread ? { senderThread } : {}) },
        };
        if (client.linkExpiresAt) extraHeaders = { [LINK_EXPIRES_AT_HEADER]: client.linkExpiresAt };
      }
    }
    if (!caller) {
      const origin = new URL(request.url).origin;
      return json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer realm="openseek", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    if (request.method === "GET")
      return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }
    const messages = Array.isArray(body) ? (body as JsonRpcRequest[]) : [body as JsonRpcRequest];
    const replies = (await Promise.all(messages.map((message) => handle(message, caller)))).filter(
      (reply) => reply !== null,
    );
    if (replies.length === 0) return new Response(null, { status: 202, headers: extraHeaders });
    return json(Array.isArray(body) ? replies : replies[0], 200, extraHeaders);
  }

  return { route, listTools, callTool };
}

/** `<environmentId>/<threadId>/<title>`, each URI-encoded; a malformed header only loses the name. */
function parseSenderThread(header: string | null): McpClientCaller["senderThread"] {
  if (header === null) return undefined;
  const parts = header.trim().split("/");
  if (parts.length !== 3) return undefined;
  try {
    const [environmentId, threadId, title] = parts.map((part) => decodeURIComponent(part));
    return environmentId && threadId ? { environmentId, threadId, title: (title ?? "").slice(0, 200) } : undefined;
  } catch {
    return undefined;
  }
}
