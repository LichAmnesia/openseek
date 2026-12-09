// Calls ported toolkits through the real /mcp route, as an agent would.
import type { CallerModes } from "../../src/mcp/toolkits/common.ts";
import { type McpCapability, type McpToolDefinition, McpTokens, mcpServer } from "../../src/mcp/server.ts";

export interface ToolResult {
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

export function toolClient(
  tools: ReadonlyArray<McpToolDefinition>,
  options: { threadId?: string; enabled?: (capability: McpCapability) => boolean } = {},
) {
  const tokens = new McpTokens();
  const server = mcpServer({
    tokens,
    tools,
    enabled: (capability) => options.enabled?.(capability) ?? true,
    version: "test",
  });
  const token = tokens.issue(options.threadId ?? "thread-1");
  let id = 0;
  const rpc = async (method: string, params?: unknown) => {
    const response = (await server.route(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, ...(params === undefined ? {} : { params }) }),
      }),
      "/mcp",
    )) as Response;
    return (await response.json()) as { result?: Record<string, unknown> };
  };
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await rpc("tools/call", { name, arguments: args })).result as unknown as ToolResult;
  const errorText = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    if (!result.isError) throw new Error(`${name} succeeded: ${JSON.stringify(result.structuredContent)}`);
    return result.content[0]?.text ?? "";
  };
  return { rpc, call, errorText };
}

/** A live full-access/default caller, or another mode for refusal tests. */
export const callerAs =
  (modes: Partial<CallerModes> = {}) =>
  (): CallerModes => ({
    projectId: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    live: true,
    ...modes,
  });
