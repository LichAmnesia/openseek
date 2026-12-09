// The MCP servers a thread's native agents get: the environment's servers from Settings → Tools,
// with the thread's project overrides and its own switches applied, disabled ones dropped, and stored secrets filled in.
// Ported from upstream's resolveAgentTools (apps/server/src/mcp/resolveAgentTools.ts @962ed9cb).
import type { ServerSettings, ThreadToolOverrides } from "@openseek-gui/contracts";
import { applyThreadToolOverrides } from "@openseek-gui/shared/agentTools";
import { resolveProjectSettings } from "@openseek-gui/shared/projectSettings";

import type { NativeMcpServer } from "../../../cli/src/agent/native/types.ts";

const record = (variables: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
  Object.fromEntries(variables.filter((v) => v.value.length > 0).map((v) => [v.name, v.value]));

/** `settings` must be secret-materialized (SettingsStore.materialized()). */
export function agentMcpServers(
  settings: ServerSettings,
  projectId: string | null,
  threadOverrides?: ThreadToolOverrides,
): NativeMcpServer[] {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId as never).settings,
    threadOverrides,
  );
  return Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]): NativeMcpServer => {
      const transport = server.transport;
      return transport.type === "stdio"
        ? { name, transport: { type: "stdio", command: transport.command, args: [...transport.args], env: record(transport.env) } }
        : { name, transport: { type: "http", url: transport.url, headers: record(transport.headers) } };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}
