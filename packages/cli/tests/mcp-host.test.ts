import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpClientHandle } from "@openseek/mcp";
import { getMcpRouter } from "@openseek/tool";
import { startMcp } from "../src/mcp-host.ts";

function home(servers: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-host-"));
  mkdirSync(join(dir, ".openseek"));
  writeFileSync(join(dir, ".openseek", "mcp.json"), JSON.stringify({ servers }));
  return dir;
}

describe("startMcp", () => {
  test("connects configured servers for the MCP tools and closes them on exit", async () => {
    const closed: string[] = [];
    const dir = home({ fake: { transport: "stdio", command: "fake-server" } });
    const host = startMcp(dir, {
      home: dir,
      connectImpl: async (c) => ({ name: c.name, close: async () => void closed.push(c.name) }) as unknown as McpClientHandle,
    });
    await host.ready;
    expect(getMcpRouter()?.get("fake")).toBeDefined();
    await host.close();
    expect(closed).toEqual(["fake"]);
    expect(getMcpRouter()).toBeUndefined();
  });

  test("a failing server does not fail the host", async () => {
    const dir = home({ bad: { transport: "stdio", command: "nope" } });
    const host = startMcp(dir, {
      home: dir,
      connectImpl: async () => {
        throw new Error("spawn failed");
      },
    });
    await host.ready;
    expect(getMcpRouter()?.list()).toEqual([]);
    await host.close();
  });

  test("a real stdio server connects and closes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-host-"));
    const script = join(dir, "server.mjs");
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  const result = m.method === "initialize"
    ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
    : m.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
}
`,
    );
    mkdirSync(join(dir, ".openseek"));
    writeFileSync(join(dir, ".openseek", "mcp.json"), JSON.stringify({ servers: { real: { transport: "stdio", command: process.execPath, args: [script] } } }));
    const host = startMcp(dir, { home: dir });
    await host.ready;
    const handle = getMcpRouter()?.get("real");
    expect(handle).toBeDefined();
    expect((await handle?.listTools())?.map((t) => t.name)).toEqual(["ping"]);
    await host.close();
    expect(getMcpRouter()).toBeUndefined();
  });

  test("no configured servers: no router", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-host-"));
    const host = startMcp(dir, { home: dir });
    await host.ready;
    expect(getMcpRouter()).toBeUndefined();
    await host.close();
  });
});
