import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { McpApps, mcpAppContextText, mcpToolTarget } from "../../src/orch2/mcpApps.ts";
import { McpConnectionPool, mcpToolCatalog, poolRouter } from "../../src/orch2/mcpClient.ts";
import type { Json } from "../../src/orch2/store.ts";

const server = {
  name: "demo",
  transport: { type: "stdio" as const, command: process.execPath, args: [join(import.meta.dir, "../fixtures/fakeMcpAppServer.mjs")], env: {} },
};

function setup() {
  const items = new Map<string, Json>();
  const saved: string[] = [];
  const contexts: Array<[string, string, unknown]> = [];
  const parents: Record<string, string> = { fork: "t1" };
  const apps = new McpApps({
    serversFor: () => [server],
    itemOf: (_threadId, itemId) => items.get(itemId) ?? null,
    parentOf: (threadId) => parents[threadId] ?? null,
    saveHtml: (threadId, html) => {
      saved.push(html);
      return `${threadId}-doc-html`;
    },
    setContext: (threadId, itemId, entry) => contexts.push([threadId, itemId, entry]),
  });
  return { apps, items, saved, contexts };
}

let open: McpApps | undefined;
afterEach(() => open?.close());

describe("MCP apps", () => {
  test("names Claude and Codex MCP tools by server", () => {
    expect(mcpToolTarget("mcp__demo__show", [server])).toEqual({ server, tool: "show" });
    expect(mcpToolTarget("demo.show", [server])).toEqual({ server, tool: "show" });
    expect(mcpToolTarget("bash", [server])).toBeNull();
  });

  test("a finished app tool becomes an app; its frame calls tools and reads resources", async () => {
    const { apps, items, saved, contexts } = setup();
    open = apps;
    const row: Json = { id: "i1", type: "dynamic_tool", toolName: "mcp__demo__show", status: "completed", output: "shown" };
    const output = await apps.capture("t1", row);
    expect(output).toEqual({
      t3McpApp: {
        attachmentId: "t1-doc-html",
        server: "demo",
        tool: "show",
        resourceUri: "ui://demo/app.html",
        csp: { connectDomains: ["https://api.example.com"] },
        prefersBorder: true,
      },
      result: { content: [{ type: "text", text: "shown" }] },
    });
    expect(saved[0]).toContain("Content-Security-Policy");
    expect(saved[0]).toContain("connect-src https://api.example.com");

    // A plain tool stays a plain row.
    expect(await apps.capture("t1", { ...row, toolName: "mcp__demo__add" })).toBeNull();

    items.set("i1", { ...row, output });
    const target = { threadId: "t1", itemId: "i1" };
    expect(await apps.toolInfo({ ...target, name: "add" })).toMatchObject({ callable: true, readOnly: true, title: "Add" });
    expect(await apps.toolInfo({ ...target, name: "secret" })).toMatchObject({ callable: false });
    expect(await apps.callTool({ ...target, name: "add", arguments: { a: 2, b: 3 } })).toEqual({
      content: [{ type: "text", text: "5" }],
      structuredContent: { sum: 5 },
    });
    await expect(apps.callTool({ ...target, name: "secret", arguments: {} })).rejects.toMatchObject({ reason: "tool-not-callable" });
    expect((await apps.readResource({ ...target, uri: "ui://demo/app.html" })).contents).toHaveLength(1);
    await expect(apps.toolInfo({ threadId: "t1", itemId: "missing", name: "add" })).rejects.toMatchObject({ reason: "not-an-app" });

    // Notes go to the app's thread or its forks only, as text.
    await apps.updateModelContext({ ...target, conversationThreadId: "fork", content: [{ type: "text", text: "picked B" }] });
    expect(contexts[0]).toEqual(["fork", "i1", expect.objectContaining({ server: "demo", tool: "show", text: "picked B" })]);
    await expect(apps.updateModelContext({ ...target, conversationThreadId: "other" })).rejects.toMatchObject({ reason: "not-an-app" });
    await expect(
      apps.updateModelContext({ ...target, conversationThreadId: "t1", content: [{ type: "image", data: "x" }] }),
    ).rejects.toMatchObject({ reason: "unsupported-content" });
    await apps.updateModelContext({ ...target, conversationThreadId: "t1" });
    expect(contexts.at(-1)).toEqual(["t1", "i1", null]);
  });

  test("a turn carries the thread's app notes", () => {
    expect(mcpAppContextText(undefined)).toBe("");
    expect(
      mcpAppContextText({ "i/1": { server: "demo", tool: "show", text: "picked B", updatedAt: "2026-12-08T00:00:00.000Z" } }),
    ).toBe('<app_context key="mcp_app_i_1" updated="2026-12-08T00:00:00.000Z">\npicked B\n</app_context>');
  });

  test("the default agent's mcp tools reach settings servers; app-only tools stay out of its catalog", async () => {
    const pool = new McpConnectionPool();
    try {
      const catalog = await mcpToolCatalog(pool, [server]);
      expect(catalog).toContain('server "demo", tool "show": Shows the demo app');
      expect(catalog).toContain('tool "secret"');
      expect(catalog).not.toContain('tool "add"');
      const router = poolRouter(pool, [server]);
      expect(await router.get("demo")!.callTool("add", { a: 1, b: 1 })).toEqual({ content: [{ type: "text", text: "2" }], isError: false });
      expect(router.get("other")).toBeUndefined();
    } finally {
      pool.closeAll();
    }
  });
});
