import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { agentToolsHandlers, summarize } from "../../src/rpc/handlers/agentTools.ts";
import { rpc } from "./harness.ts";

const home = mkdtempSync(join(tmpdir(), "tools-home-"));
const project = mkdtempSync(join(tmpdir(), "tools-proj-"));
mkdirSync(join(home, ".openseek", "skills", "deploy"), { recursive: true });
writeFileSync(join(home, ".openseek", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Ship it\n---\nSteps\n");
writeFileSync(
  join(home, ".openseek", "mcp.json"),
  JSON.stringify({ servers: { github: { transport: "stdio", command: "gh-mcp", args: ["--token", "abc123"] }, Bad_Name: { transport: "stdio", command: "x" } } }),
);
mkdirSync(join(project, ".openseek"), { recursive: true });
writeFileSync(
  join(project, ".openseek", "mcp.json"),
  JSON.stringify({ servers: { docs: { transport: "sse", url: "https://docs.example/sse?api_key=zzz", disabled: true } } }),
);

const info = { environmentId: "env-tools", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: agentToolsHandlers({
    instanceId: "openseek",
    home,
    cwdFor: ({ threadId, projectId }) => (threadId === "missing" ? null : projectId === "p1" ? project : threadId || projectId ? null : process.cwd()),
  }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("tools.list", () => {
  test("lists MCP servers from both files and skills, without secrets", async () => {
    const result: any = await call.value((c) => c("tools.list", { projectId: "p1" }));
    expect(result.mcpServers).toEqual([
      { name: "github", summary: "gh-mcp --token •••", definedBy: "settings", settingsEnabled: true, enabled: true },
      { name: "docs", summary: "https://docs.example/sse?api_key=%E2%80%A2%E2%80%A2%E2%80%A2", definedBy: "project", settingsEnabled: false, enabled: false },
    ]);
    expect(JSON.stringify(result)).not.toContain("abc123");
    expect(JSON.stringify(result)).not.toContain("zzz");
    expect(result.skills).toEqual([{ name: "deploy", description: "Ship it", providers: ["openseek"], settingsEnabled: true, enabled: true }]);
    const missing: any = await call.value((c) => c("tools.list", { threadId: "missing" })).catch((e) => e);
    expect(missing._tag).toBe("AgentToolsListError");
  });

  test("summaries mask key=value arguments", () => {
    expect(summarize({ command: "srv", args: ["API_KEY=1", "--port", "3"] })).toBe("srv API_KEY=••• --port 3");
  });
});

describe("mcpGateway", () => {
  test("lists the environment's servers with the gateway off, without secrets", async () => {
    const result: any = await call.value((c) => c("mcpGateway.servers", {}));
    expect(result).toEqual({
      enabled: false,
      servers: [{ name: "github", summary: "gh-mcp --token •••", unavailable: "runs-locally", signIn: "no-sign-in" }],
    });
    expect(await call.value((c) => c("mcpGateway.serverIcons", {}))).toEqual({ icons: {} });
  });

  test("sign-in is refused with a typed error", async () => {
    const error: any = await call.value((c) => c("mcpGateway.signIn.start", { server: "github" })).catch((e) => e);
    expect(error._tag).toBe("ProviderMcpSignInError");
    expect(error.server).toBe("github");
  });
});

describe("tools.list with GUI settings", () => {
  test("lists Settings → Tools servers first, project overrides applied", async () => {
    const { SettingsStore } = await import("../../src/rpc/settings.ts");
    const store = new SettingsStore();
    store.update({
      patch: {
        mcpServers: {
          echo: { enabled: true, transport: { type: "stdio", command: "echo-mcp", args: [], env: [{ name: "K", value: "v", sensitive: true }] } },
          github: { enabled: true, transport: { type: "http", url: "https://gh.example/mcp", headers: [] } },
        },
      },
    });
    const withSettings = startUpstreamServer({
      host: "127.0.0.1",
      port: 0,
      info,
      handlers: agentToolsHandlers({ instanceId: "openseek", home, settings: () => store.get() as never, cwdFor: () => process.cwd() }),
    });
    try {
      const result: any = await rpc(withSettings.port!).value((c) => c("tools.list", {}));
      expect(result.mcpServers.map((s: any) => [s.name, s.definedBy, s.enabled])).toEqual([
        ["echo", "settings", true],
        ["github", "settings", true],
      ]);
      expect(JSON.stringify(result)).not.toContain('"v"');
    } finally {
      withSettings.stop(true);
    }
  });
});
