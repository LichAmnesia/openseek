import { expect, test } from "bun:test";

import { ServerSettings } from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { agentMcpServers } from "../../src/orch2/agentMcpServers.ts";

const decode = Schema.decodeUnknownSync(Schema.toCodecJson(ServerSettings));

test("enabled servers with project overrides applied, sorted, empty variables dropped", () => {
  const settings = decode({
    mcpServers: {
      zeta: { enabled: true, transport: { type: "http", url: "https://z.example/mcp", headers: [{ name: "X-Key", value: "k" }] } },
      alpha: { enabled: true, transport: { type: "stdio", command: "a", args: ["1"], env: [{ name: "EMPTY", value: "" }, { name: "TOKEN", value: "t" }] } },
      off: { enabled: false, transport: { type: "stdio", command: "o" } },
    },
    projectSettingsOverrides: { p1: { mcpServers: { alpha: { enabled: false } } } },
  });
  expect(agentMcpServers(settings, null)).toEqual([
    { name: "alpha", transport: { type: "stdio", command: "a", args: ["1"], env: { TOKEN: "t" } } },
    { name: "zeta", transport: { type: "http", url: "https://z.example/mcp", headers: { "X-Key": "k" } } },
  ]);
  expect(agentMcpServers(settings, "p1").map((s) => s.name)).toEqual(["zeta"]);
});

test("a thread's own switches win over settings", () => {
  const settings = decode({
    mcpServers: {
      a: { enabled: true, transport: { type: "stdio", command: "a" } },
      b: { enabled: false, transport: { type: "stdio", command: "b" } },
    },
  });
  expect(agentMcpServers(settings, null, { mcpServers: { a: false, b: true } }).map((s) => s.name)).toEqual(["b"]);
});
