import { beforeEach, describe, expect, test } from "bun:test";

import type { RpcCall } from "../../src/mcp/server.ts";
import type { CallerModes } from "../../src/mcp/toolkits/common.ts";
import { environmentTools } from "../../src/mcp/toolkits/environment.ts";
import { agentMcpServers } from "../../src/orch2/agentMcpServers.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import type { PlainHandlers } from "../../src/rpc/server.ts";
import { SettingsStore } from "../../src/rpc/settings.ts";
import { callerAs, toolClient } from "./toolkitHarness.ts";

const info = { environmentId: "env-test", label: "Test box", serverVersion: "0.0.0", cwd: "/tmp" };

let settings: SettingsStore;
let handlers: PlainHandlers;
let modes: () => CallerModes;
let client: ReturnType<typeof toolClient>;

const rpc: RpcCall = async <T>(method: string, payload: unknown) => {
  const handler = handlers[method];
  if (!handler) throw new Error(`No RPC method ${method}`);
  return (await (handler as (p: unknown, c: { signal: AbortSignal }) => Promise<unknown>)(payload, {
    signal: AbortSignal.timeout(5_000),
  })) as T;
};

beforeEach(() => {
  settings = new SettingsStore();
  handlers = {
    ...bootHandlers(info, () => [], settings),
    "server.getHostResources": async () => ({
      cpuCount: 8,
      cpuUtilization: 0.25,
      availableMemoryBytes: 4e9,
      totalMemoryBytes: 16e9,
      diskFreeBytes: 123.45e9,
    }),
  };
  modes = callerAs();
  client = toolClient(
    environmentTools({ rpc, caller: () => modes(), listProjects: () => [{ id: "project-1" }] }),
  );
});

describe("openseek_environment_*", () => {
  test("read returns identity, preferences and machine load", async () => {
    const read = await client.call("openseek_environment_read");
    expect(read.isError).toBe(false);
    expect(read.structuredContent).toMatchObject({
      environmentId: "env-test",
      label: "Test box",
      serverVersion: "0.0.0",
      preferences: { sourceControlWritingStyle: { truncated: false } },
      machine: { cpuCount: 8, cpuUsedPercent: 25, memoryAvailableGb: 4, memoryTotalGb: 16, diskFreeGb: 123.5 },
    });
    expect(read.structuredContent?.platform).toHaveProperty("os");
  });

  test("preferences update writes settings and returns the new preferences", async () => {
    const updated = await client.call("openseek_environment_preferences_update", {
      newWorktreesStartFromOrigin: false,
      defaultThreadEnvMode: "worktree",
      sourceControlWritingStyle: { customInstructions: "Short." },
    });
    expect(updated.isError).toBe(false);
    expect(updated.structuredContent).toMatchObject({
      newWorktreesStartFromOrigin: false,
      defaultThreadEnvMode: "worktree",
      sourceControlWritingStyle: { customInstructions: "Short.", truncated: false },
    });
    expect(settings.get()).toMatchObject({ newWorktreesStartFromOrigin: false, defaultThreadEnvMode: "worktree" });
  });

  test("preferences update needs a full-access/default caller", async () => {
    modes = callerAs({ interactionMode: "plan" });
    expect(
      await client.errorText("openseek_environment_preferences_update", { newWorktreesStartFromOrigin: false }),
    ).toContain("full-access/default");
  });
});

describe("openseek_mcp_server*", () => {
  test("adds, reads, keeps a stored secret, and removes an environment server", async () => {
    const added = await client.call("openseek_mcp_server_update", {
      name: "docs",
      server: { url: "https://example.test/mcp", headers: { "X-Plain": "a" } },
    });
    expect(added.isError).toBe(false);
    expect(added.structuredContent).toEqual({
      servers: { docs: { enabled: true, url: "https://example.test/mcp", headers: { "X-Plain": "a" } } },
    });

    // A secret typed in Settings is stored; the agent only sees that it is there.
    settings.update({
      patch: {
        mcpServers: {
          docs: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://example.test/mcp",
              headers: [{ name: "Authorization", value: "Bearer s3cret", sensitive: true }],
            },
          },
        },
      },
    });
    const read = await client.call("openseek_mcp_servers_read");
    expect(read.structuredContent).toEqual({
      servers: {
        docs: { enabled: true, url: "https://example.test/mcp", headers: { Authorization: { stored: true } } },
      },
    });

    const kept = await client.call("openseek_mcp_server_update", {
      name: "docs",
      server: { url: "https://example.test/v2", headers: { Authorization: { stored: true } } },
    });
    expect(kept.isError).toBe(false);
    const [docs] = agentMcpServers(settings.materialized(), null);
    expect(docs).toMatchObject({
      name: "docs",
      transport: { url: "https://example.test/v2", headers: { Authorization: "Bearer s3cret" } },
    });

    expect(
      await client.errorText("openseek_mcp_server_update", {
        name: "docs",
        server: { url: "https://example.test/v2", headers: { Other: { stored: true } } },
      }),
    ).toBe("No secret is stored for Other.");
    expect(
      await client.errorText("openseek_mcp_server_update", {
        name: "docs",
        server: { url: "https://example.test/v2", headers: { Token: { secretRef: "secret-1" } } },
      }),
    ).toContain("cannot read a `secretRef`");

    const removed = await client.call("openseek_mcp_server_update", { name: "docs", server: null });
    expect(removed.structuredContent).toEqual({ servers: {} });
  });

  test("a project's own server and a switch on the environment's", async () => {
    await client.call("openseek_mcp_server_update", {
      name: "tools",
      server: { command: "tools-mcp", args: ["--stdio"], env: { MODE: "x" } },
    });
    const own = await client.call("openseek_mcp_server_update", {
      projectId: "project-1",
      name: "local",
      server: { command: "local-mcp" },
    });
    expect(own.isError).toBe(false);
    const switched = await client.call("openseek_mcp_server_update", {
      projectId: "project-1",
      name: "tools",
      server: { enabled: false },
    });
    expect(switched.structuredContent).toEqual({
      servers: {
        local: { enabled: true, command: "local-mcp", args: [], env: {} },
        tools: { enabled: false },
      },
    });
    expect(agentMcpServers(settings.materialized(), "project-1").map((server) => server.name)).toEqual(["local"]);
    expect(
      await client.errorText("openseek_mcp_server_update", {
        projectId: "project-1",
        name: "missing",
        server: { enabled: false },
      }),
    ).toBe("The environment has no server by that name to switch.");
    expect(
      await client.errorText("openseek_mcp_servers_read", { projectId: "project-2" }),
    ).toBe("The project was not found.");
    const cleared = await client.call("openseek_mcp_server_update", { projectId: "project-1", name: "local", server: null });
    expect(Object.keys(cleared.structuredContent?.servers as object)).toEqual(["tools"]);
  });

  test("validates the transport", async () => {
    expect(
      await client.errorText("openseek_mcp_server_update", { name: "bad", server: { enabled: true } }),
    ).toBe("Give either `command` or `url`.");
    expect(
      await client.errorText("openseek_mcp_server_update", {
        name: "bad",
        server: { command: "x", headers: { A: "b" } },
      }),
    ).toBe("`headers` go with `url`.");
  });
});
