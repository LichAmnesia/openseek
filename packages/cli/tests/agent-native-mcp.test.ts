import { expect, test } from "bun:test";

import { acpMcpServers } from "../src/agent/native/acp.ts";
import { claudeArgs, claudeMcpConfig } from "../src/agent/native/claude.ts";
import { codexMcpConfig } from "../src/agent/native/codex.ts";
import type { NativeMcpServer } from "../src/agent/native/types.ts";

const servers: NativeMcpServer[] = [
  { name: "github", transport: { type: "stdio", command: "gh-mcp", args: ["serve"], env: { GITHUB_TOKEN: "t" } } },
  { name: "docs", transport: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer x" } } },
];

test("codex gets one mcp_servers key per server", () => {
  expect(codexMcpConfig(servers)).toEqual({
    "mcp_servers.github": { command: "gh-mcp", args: ["serve"], env: { GITHUB_TOKEN: "t" } },
    "mcp_servers.docs": { url: "https://docs.example/mcp", http_headers: { Authorization: "Bearer x" } },
  });
});

test("ACP agents get session/new mcpServers with name/value lists", () => {
  expect(acpMcpServers(servers)).toEqual([
    { name: "github", command: "gh-mcp", args: ["serve"], env: [{ name: "GITHUB_TOKEN", value: "t" }] },
    { type: "http", name: "docs", url: "https://docs.example/mcp", headers: [{ name: "Authorization", value: "Bearer x" }] },
  ]);
});

test("claude reads them from a config file, never from argv", () => {
  expect(claudeMcpConfig(servers).mcpServers.github).toEqual({
    type: "stdio",
    command: "gh-mcp",
    args: ["serve"],
    env: { GITHUB_TOKEN: "t" },
  });
  const args = claudeArgs(
    { provider: "claude", agent: "claude" } as never,
    { session: null, policy: { sandbox: "off" } as never },
    "s1",
    undefined,
    { configPath: "/tmp/x/mcp.json", servers: ["github", "docs"] },
  );
  expect(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 2)).toEqual(["--mcp-config", "/tmp/x/mcp.json"]);
  expect(args.join(" ")).not.toContain("Bearer");
  expect(args).toContain("mcp__github");
  expect(args).toContain("mcp__docs");
});
