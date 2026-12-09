// A stdio MCP server with one app tool, one app-only tool and one model-only tool.
import { createInterface } from "node:readline";

const tools = [
  { name: "show", description: "Shows the demo app", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://demo/app.html" } } },
  { name: "add", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, title: "Add" }, _meta: { ui: { visibility: ["app"] } } },
  { name: "secret", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["model"] } } },
];
const html = "<!doctype html><html><body><h1>Demo app</h1></body></html>";

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      return reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "demo", version: "1" } });
    case "tools/list":
      return reply(message.id, { tools });
    case "resources/read":
      return reply(message.id, {
        contents: [{ uri: message.params.uri, mimeType: "text/html;profile=mcp-app", text: html, _meta: { ui: { csp: { connectDomains: ["https://api.example.com"] }, prefersBorder: true } } }],
      });
    case "tools/call": {
      const { a = 0, b = 0 } = message.params.arguments ?? {};
      return reply(message.id, { content: [{ type: "text", text: String(a + b) }], structuredContent: { sum: a + b } });
    }
    default:
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } })}\n`);
  }
});
