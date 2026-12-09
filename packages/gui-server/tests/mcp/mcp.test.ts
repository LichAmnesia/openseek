import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Schema from "effect/Schema";

import { deviceTools } from "../../src/mcp/deviceTools.ts";
import { previewTools } from "../../src/mcp/previewTools.ts";
import {
  type McpCapability,
  type McpToolDefinition,
  McpTokens,
  McpToolError,
  mcpServer,
} from "../../src/mcp/server.ts";
import { findPreviewBrowser } from "../../src/preview/cdp.ts";
import { PreviewManager } from "../../src/preview/previewManager.ts";

const browser = findPreviewBrowser();
const scratch = mkdtempSync(join(tmpdir(), "openseek-mcp-"));

function client(server: ReturnType<typeof mcpServer>, token: string | null) {
  let id = 0;
  const post = (body: unknown) =>
    server.route(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
      "/mcp",
    ) as Promise<Response>;
  const rpc = async (method: string, params?: unknown) => {
    const response = await post({
      jsonrpc: "2.0",
      id: ++id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await rpc("tools/call", { name, arguments: args });
    return reply.result as {
      isError: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text?: string; data?: string }>;
    };
  };
  return { post, rpc, call };
}

const echo: McpToolDefinition = {
  name: "echo_device",
  title: "Echo",
  description: "Echoes",
  parameters: Schema.Struct({ word: Schema.String }),
  annotations: { readOnlyHint: true },
  capability: "device",
  handler: async (input: { word: string }, caller) => {
    if (input.word === "boom") throw new McpToolError("boom happened");
    return { structured: { word: input.word, threadId: caller.threadId } };
  },
};

describe("built-in MCP server", () => {
  const tokens = new McpTokens();
  const on = new Set<McpCapability>(["device"]);
  const server = mcpServer({
    tokens,
    tools: [echo],
    enabled: (capability) => on.has(capability),
    version: "1.0.0",
  });
  const token = tokens.issue("thread-a");

  test("a thread keeps one token, and a revoked token stops working", async () => {
    expect(tokens.issue("thread-a")).toBe(token);
    expect(tokens.issue("thread-b")).not.toBe(token);
    const other = tokens.issue("thread-c");
    tokens.revokeThread("thread-c");
    expect(tokens.resolve(other)).toBeNull();
  });

  test("callers without a valid bearer token are refused", async () => {
    expect(
      (await client(server, null).post({ jsonrpc: "2.0", id: 1, method: "ping" })).status,
    ).toBe(401);
    expect(
      (await client(server, "nope").post({ jsonrpc: "2.0", id: 1, method: "ping" })).status,
    ).toBe(401);
    expect(await server.route(new Request("http://127.0.0.1/other"), "/other")).toBeNull();
  });

  test("initialize, notifications, batches and unknown methods", async () => {
    const { post, rpc } = client(server, token);
    const init = await rpc("initialize", { protocolVersion: "2025-03-26" });
    expect(init.result?.protocolVersion).toBe("2025-03-26");
    expect((init.result?.serverInfo as { name: string }).name).toBe("openseek");
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const batch = (await (
      await post([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "nope" },
      ])
    ).json()) as Array<{ error?: { code: number } }>;
    expect(batch).toHaveLength(2);
    expect(batch[1]!.error?.code).toBe(-32601);
  });

  test("tools follow their capability, decode their input and report failures as tool errors", async () => {
    const { rpc, call } = client(server, token);
    const listed = (await rpc("tools/list")).result?.tools as Array<{
      name: string;
      inputSchema: { type: string; properties: object };
    }>;
    expect(listed.map((tool) => tool.name)).toEqual(["echo_device"]);
    expect(listed[0]!.inputSchema.type).toBe("object");
    expect(listed[0]!.inputSchema.properties).toHaveProperty("word");

    const ok = await call("echo_device", { word: "hi" });
    expect(ok.isError).toBe(false);
    expect(ok.structuredContent).toEqual({ word: "hi", threadId: "thread-a" });
    expect((await call("echo_device", { word: 3 })).content[0]!.text).toContain(
      "Invalid arguments",
    );
    expect((await call("echo_device", { word: "boom" })).content[0]!.text).toBe("boom happened");
    expect((await call("missing")).isError).toBe(true);

    on.delete("device");
    expect(((await rpc("tools/list")).result?.tools as unknown[]).length).toBe(0);
    const off = await call("echo_device", { word: "hi" });
    expect(off.isError).toBe(true);
    expect(off.content[0]!.text).toContain("Settings > Devices");
    on.add("device");
  });
});

describe("device_* tools", () => {
  const snapshot = {
    hostStatus: "ready",
    hostStatuses: { local: { status: "ready" } },
    hosts: [{ id: "local", label: "This Mac" }],
    devices: [
      { id: "IOS-1", name: "iPhone 17 Pro", platform: "ios", version: "26.0", booted: false },
      { id: "emulator-5554", name: "Pixel", platform: "android", version: "15", booted: true },
    ],
    sessions: [{ threadId: "t1", hostId: "local", deviceId: "IOS-1" }],
  };
  const devices = { snapshot: () => snapshot, list: async () => snapshot } as never;
  const tokens = new McpTokens();
  const server = mcpServer({
    tokens,
    tools: deviceTools({ devices, toolsDir: scratch, stateDir: scratch }),
    enabled: () => true,
    version: "1",
  });
  const { call } = client(server, tokens.issue("t1"));

  test("device_list shows this thread's open devices", async () => {
    const listed = await call("device_list");
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent?.open).toEqual([{ hostId: "local", deviceId: "IOS-1" }]);
    expect((await call("device_list", { hostId: "elsewhere" })).content[0]!.text).toContain(
      "No device host elsewhere",
    );
  });

  test("device_open asks for a platform when both kinds are there", async () => {
    const opened = await call("device_open", {});
    expect(opened.isError).toBe(true);
    expect(opened.content[0]!.text).toContain("pass platform or deviceId");
    expect((await call("device_open", { deviceId: "nope" })).content[0]!.text).toContain(
      "No device nope",
    );
  });
});

describe.skipIf(browser === null)("preview_* tools", () => {
  const previews = new PreviewManager({ executable: () => browser, dataDir: scratch });
  const site = Bun.serve({
    port: 0,
    fetch: (request) =>
      new Response(
        new URL(request.url).pathname === "/next"
          ? "<!doctype html><title>Next</title><h2>Second page</h2>"
          : `<!doctype html><title>Form</title>
<h1>Order</h1><nav><a href="/next">Next page</a></nav>
<label>Name <input id=name></label>
<select id=size><option value=s>Small</option><option value=l>Large</option></select>
<button onclick="document.getElementById('out').textContent = 'hello ' + document.getElementById('name').value + ' ' + document.getElementById('size').value; console.log('sent')">Send</button>
<button onclick="document.getElementById('out').textContent = 'answer ' + prompt('Why?')">Ask</button>
<input type=file id=file><p id=out></p><div style="height:4000px"></div>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
  const tokens = new McpTokens();
  const encoded: string[] = [];
  const server = mcpServer({
    tokens,
    tools: previewTools({
      previews,
      artifactsDir: join(scratch, "artifacts"),
      encode: async (_frames, _fps, output) => {
        encoded.push(output);
        writeFileSync(output, "video");
      },
    }),
    enabled: () => true,
    version: "1",
  });
  const { call } = client(server, tokens.issue("thread-p"));
  const url = `http://localhost:${site.port}/`;

  afterAll(() => {
    for (const pid of previews.browserPids()) process.kill(pid);
    previews.shutdown();
    site.stop(true);
  });

  test("an agent opens a tab, reads it, fills a form and answers a dialog", async () => {
    expect((await call("preview_status")).structuredContent?.tabId).toBeNull();
    const opened = await call("preview_open", { url });
    expect(opened.isError).toBe(false);
    expect(opened.structuredContent).toMatchObject({
      url,
      title: "Form",
      loading: false,
      control: { owner: "agent", ownedByCaller: true },
    });

    const snapshot = await call("preview_snapshot", { includeImage: true });
    const tree = String(snapshot.structuredContent?.accessibilityTree);
    expect(tree).toContain('heading "Order" [level=1]');
    expect(snapshot.content.some((part) => part.type === "image")).toBe(true);
    expect(snapshot.structuredContent?.screenshot).toMatchObject({
      mimeType: "image/png",
      width: 1280,
      height: 800,
    });
    const ref = (pattern: RegExp) => `aria-ref=${pattern.exec(tree)![1]}`;

    expect(
      (
        await call("preview_act", {
          action: "type",
          locator: ref(/textbox "Name" \[ref=(\S+)\]/),
          text: "Ada",
        })
      ).isError,
    ).toBe(false);
    expect(
      (await call("preview_act", { action: "select", locator: "#size", values: ["Large"] }))
        .structuredContent,
    ).toEqual({ selected: ["l"] });
    expect(
      (await call("preview_act", { action: "select", locator: "#size", values: ["Huge"] }))
        .content[0]!.text,
    ).toContain("No option");
    expect(
      (await call("preview_act", { action: "click", locator: ref(/button "Send" \[ref=(\S+)\]/) }))
        .isError,
    ).toBe(false);
    expect((await call("preview_wait_for", { text: "hello Ada l" })).isError).toBe(false);
    expect(
      (await call("preview_act", { action: "hover", x: 10, y: 10, modifiers: ["Shift"] }))
        .content[0]!.text,
    ).toContain("only press does");

    await call("preview_act", { action: "click", locator: "text=Ask" });
    const asking = await call("preview_status");
    expect(asking.structuredContent?.dialog).toMatchObject({ type: "prompt", message: "Why?" });
    expect((await call("preview_evaluate", { expression: "1" })).content[0]!.text).toContain(
      "preview_dialog",
    );
    await call("preview_dialog", { accept: true, promptText: "because" });
    expect(
      (await call("preview_evaluate", { expression: "document.getElementById('out').textContent" }))
        .structuredContent,
    ).toEqual({ value: "answer because" });

    await call("preview_act", {
      action: "upload",
      locator: "#file",
      paths: [join(scratch, "artifacts", "..", "upload.txt")],
    }).then((result) => expect(result.content[0]!.text).toContain("No file at"));
    writeFileSync(join(scratch, "upload.txt"), "x");
    await call("preview_act", {
      action: "upload",
      locator: "#file",
      paths: [join(scratch, "upload.txt")],
    });
    expect(
      (
        await call("preview_evaluate", {
          expression: "document.getElementById('file').files[0].name",
        })
      ).structuredContent,
    ).toEqual({ value: "upload.txt" });

    await call("preview_act", { action: "scroll", deltaY: 600 });
    expect(
      Number((await call("preview_evaluate", { expression: "scrollY" })).structuredContent?.value),
    ).toBeGreaterThan(0);
    expect(
      (await call("preview_evaluate", { expression: "'x'.repeat(70000)" })).content[0]!.text,
    ).toContain("64 KB");

    const later = await call("preview_snapshot");
    expect(later.content.some((part) => part.type === "image")).toBe(false);
    expect(
      (later.structuredContent?.consoleEntries as Array<{ text: string }>).some(
        (entry) => entry.text === "sent",
      ),
    ).toBe(true);
    expect(
      (await call("preview_act", { action: "click", locator: ref(/button "Send" \[ref=(\S+)\]/) }))
        .content[0]!.text,
    ).toContain("older preview_snapshot");
  }, 60_000);

  test("navigation ends refs; resize, appearance and recording", async () => {
    const snapshot = await call("preview_snapshot");
    const link = /link "Next page" .*\[ref=(\S+)\]/.exec(
      String(snapshot.structuredContent?.accessibilityTree),
    )![1];
    const moved = await call("preview_navigate", { url: `${url}next` });
    expect(moved.structuredContent).toMatchObject({ title: "Next", loading: false });
    expect(
      (await call("preview_act", { action: "click", locator: `aria-ref=${link}` })).content[0]!
        .text,
    ).toContain("refs end when the page navigates");

    const resized = await call("preview_resize", { mode: "freeform", width: 500, height: 700 });
    expect(resized.structuredContent).toMatchObject({
      setting: { _tag: "freeform", width: 500, height: 700 },
      viewport: { width: 500, height: 700 },
    });
    await call("preview_set_appearance", { colorScheme: "dark" });
    expect(
      (
        await call("preview_evaluate", {
          expression: "[innerWidth, matchMedia('(prefers-color-scheme: dark)').matches]",
        })
      ).structuredContent,
    ).toEqual({ value: [500, true] });

    expect((await call("preview_recording_stop")).content[0]!.text).toContain("not recording");
    expect((await call("preview_recording_start")).structuredContent).toMatchObject({
      recording: true,
      maxSizeBytes: 50 * 1024 * 1024,
    });
    await Bun.sleep(600);
    const recording = await call("preview_recording_stop");
    expect(recording.structuredContent).toMatchObject({ mimeType: "video/mp4", sizeBytes: 5 });
    expect(encoded).toHaveLength(1);

    const second = await call("preview_open", { url, reuseExistingTab: false, open: false });
    expect((second.structuredContent?.tabs as unknown[]).length).toBe(2);
    expect((await call("preview_status", { tabId: "tab_missing" })).content[0]!.text).toContain(
      "No preview tab",
    );
  }, 60_000);
});
