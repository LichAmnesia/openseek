import { describe, expect, test } from "bun:test";

import { finishedToolFields, startedToolFields } from "../../src/orch2/toolItems.ts";

describe("openseek mcp tool items", () => {
  test("keep the JSON result an MCP tool returned, without openseek's [server.tool] label", () => {
    const item = startedToolFields("mcp", { server: "openseek", tool: "html_render", args: { html: "<p>x</p>" } });
    expect(item.toolName).toBe("openseek.html_render");
    const json = JSON.stringify({ htmlRender: { attachmentId: "a-html", height: 200 } });
    const done = finishedToolFields(item, { kind: "text", text: `[openseek.html_render]\n${json}` });
    expect(JSON.parse(String(done.output))).toEqual({ htmlRender: { attachmentId: "a-html", height: 200 } });
    const failed = finishedToolFields(item, { kind: "error", message: "[openseek.html_render error]\nInvalid arguments" });
    expect(failed.output).toBe("Invalid arguments");
  });

  test("leave other tools' output alone", () => {
    const item = startedToolFields("grep", { pattern: "x" });
    expect(finishedToolFields(item, { kind: "text", text: "[a.b]\nline" }).output).toBe("[a.b]\nline");
  });
});
