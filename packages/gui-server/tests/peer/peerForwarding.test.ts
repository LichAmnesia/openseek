import { describe, expect, test } from "bun:test";
import * as Schema from "effect/Schema";

import { McpTokens, type McpToolDefinition, mcpServer, takesEnvironmentId } from "../../src/mcp/server.ts";
import { environmentLinkTools, LINKED_ENVIRONMENTS_OFF, PeerForwarding, peerToolName } from "../../src/peer/peerForwarding.ts";
import type { PeerLinks } from "../../src/peer/peerLinks.ts";
import type { PeerMcpClient } from "../../src/peer/peerMcpClient.ts";

const HERE = "openseek-here";
const THERE = "openseek-there";

function setup(options: { enabled?: boolean; access?: string; linkOrigin?: unknown; runtimeMode?: string } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const link = {
    environmentId: THERE,
    label: "Box",
    urls: ["http://127.0.0.1:1"],
    access: options.access ?? "full-access",
    linkedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    lastReachedAt: null,
    lastError: null,
  };
  const links = {
    enabled: () => options.enabled ?? true,
    get: (id: string) => (id === THERE ? link : undefined),
    list: async () => [{ ...link, status: "reachable" }],
  } as unknown as PeerLinks;
  const mcp = {
    call: async (input: Record<string, unknown>) => {
      calls.push(input);
      return { structured: { remote: true, tool: input.tool }, text: "", content: [] };
    },
  } as unknown as PeerMcpClient;
  const forwarding = new PeerForwarding({
    links,
    mcp,
    environmentId: () => HERE,
    thread: (id) =>
      id === "t1"
        ? {
            id: "t1",
            title: "Caller",
            runtimeMode: options.runtimeMode ?? "full-access",
            interactionMode: "default",
            ...(options.linkOrigin ? { linkOrigin: options.linkOrigin } : {}),
          }
        : undefined,
  });
  const local: McpToolDefinition = {
    name: "openseek_project_list",
    title: "List projects",
    description: "",
    parameters: Schema.Struct({ environmentId: Schema.optional(Schema.String), limit: Schema.optional(Schema.Number) }),
    annotations: { readOnlyHint: true },
    capability: "orchestration",
    handler: async () => ({ structured: { remote: false } }),
  };
  const tokens = new McpTokens();
  const server = mcpServer({
    tokens,
    tools: [
      local,
      {
        ...local,
        name: "openseek_thread_launch",
        parameters: Schema.Struct({ environmentId: Schema.optional(Schema.String), runtimeMode: Schema.optional(Schema.String) }),
      },
      ...environmentLinkTools(forwarding),
    ],
    enabled: () => true,
    version: "test",
    forward: forwarding,
  });
  const token = tokens.issue("t1");
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await server.route(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      "/mcp",
    );
    const body = (await response!.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    return { isError: body.result.isError, text: body.result.content[0]?.text ?? "" };
  };
  return { calls, callTool };
}

describe("peer forwarding", () => {
  test("a tool naming this environment, or none, runs here", async () => {
    const { calls, callTool } = setup();
    expect((await callTool("openseek_project_list", {})).text).toContain('"remote":false');
    expect((await callTool("openseek_project_list", { environmentId: HERE })).text).toContain('"remote":false');
    expect(calls).toHaveLength(0);
  });

  test("a tool naming a linked environment goes there with the caller's modes and thread", async () => {
    const { calls, callTool } = setup({ runtimeMode: "auto-accept-edits" });
    const result = await callTool("openseek_project_list", { environmentId: THERE, limit: 2 });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('"remote":true');
    expect(calls[0]).toMatchObject({
      environmentId: THERE,
      tool: "t3_project_list",
      arguments: { limit: 2 },
      limits: { runtimeMode: "auto-accept-edits", interactionMode: "default" },
      sender: { environmentId: HERE, threadId: "t1", title: "Caller" },
    });
    expect((calls[0]?.arguments as Record<string, unknown>).environmentId).toBeUndefined();
  });

  test("nothing leaves while linked environments is off", async () => {
    const { calls, callTool } = setup({ enabled: false });
    const result = await callTool("openseek_project_list", { environmentId: THERE });
    expect(result).toEqual({ isError: true, text: LINKED_ENVIRONMENTS_OFF });
    expect(calls).toHaveLength(0);
  });

  test("work a fenced link started cannot use this environment's links", async () => {
    const { calls, callTool } = setup({ linkOrigin: { sessionId: "s", label: "Laptop", access: "approval-required" } });
    const result = await callTool("openseek_project_list", { environmentId: THERE });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("started from Laptop");
    expect(calls).toHaveLength(0);
  });

  test("a mode above the link's access is refused here with the link's words", async () => {
    const { calls, callTool } = setup({ access: "approval-required" });
    const launch = await callTool("openseek_thread_launch", { environmentId: THERE, runtimeMode: "full-access" });
    expect(launch.isError).toBe(true);
    expect(launch.text).toContain('Linked environment "Box" was linked with approval-required access');
    expect(calls).toHaveLength(0);
    expect((await callTool("openseek_thread_launch", { environmentId: THERE, runtimeMode: "approval-required" })).isError).toBe(false);
  });

  test("openseek_environment_links lists the links", async () => {
    const { callTool } = setup();
    const result = await callTool("openseek_environment_links", {});
    expect(result.text).toContain(`"environmentId":"${THERE}"`);
    expect(result.text).toContain('"status":"reachable"');
  });

  test("names and routing rules", () => {
    expect(peerToolName("openseek_thread_launch")).toBe("t3_thread_launch");
    expect(peerToolName("delegate_task")).toBe("delegate_task");
    const handoff = { name: "openseek_thread_handoff", parameters: Schema.Struct({ environmentId: Schema.optional(Schema.String) }) };
    expect(takesEnvironmentId(handoff as never)).toBe(false);
  });
});
