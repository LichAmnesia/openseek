// `openseek acp`: serve the Agent Client Protocol on stdio (see acp/agent.ts). Register it in an ACP client as a
// local command: executable `openseek`, argument `acp` (T3 Code: Settings → Providers → Add provider → Show more →
// Local ACP command).

import { writeSync } from "node:fs";
import * as acp from "@agentclientprotocol/sdk";
import { createMcpRouter, loadMcpConfig } from "@openseek/mcp";
import { defaultProvider, getProvider } from "@openseek/provider";
import {
  combinePolicies,
  createCommandPolicy,
  createPathPolicy,
  runSession,
} from "@openseek/session";
import {
  defaultRegistry as defaultToolRegistry,
  getLspRouter,
  setAgentSpawnDeps,
} from "@openseek/tool";
import { acpApp, type McpHandle, OpenSeekAcp } from "./acp/agent.ts";
import { mcpConfigsFromAcp, sessionMcpConfigs } from "./acp/convert.ts";
import { buildInfo } from "./build-info.ts";
import { loadAgentsContext, loadCliConfig } from "./index.ts";

const HELP = `openseek acp — run OpenSeek as an Agent Client Protocol agent on stdio

Register it in an ACP client (T3 Code, Zed, …) as a local command:
  executable: openseek  (an absolute path is safest: \`which openseek\`)
  arguments:  acp

Uses the provider and model from your openseek config (openseek setup / openseek model).
Sessions offer modes agent / plan / yolo and the model and reasoning options as settings;
MCP servers come from the workspace's openseek config plus the ones the client passes.
`;

/**
 * stdout carries only protocol frames. Everything else that writes to stdout (console output from tools, MCP
 * startup, libraries) is sent to stderr instead, and the protocol writes straight to fd 1.
 */
function guardStdout(): WritableStream<Uint8Array> {
  const c = console as unknown as Record<string, unknown>;
  const toErr = (...a: unknown[]) => console.error(...a);
  for (const m of [
    "log",
    "info",
    "debug",
    "dir",
    "dirxml",
    "table",
    "trace",
    "count",
    "group",
    "groupCollapsed",
    "timeLog",
    "timeEnd",
  ]) {
    if (typeof c[m] === "function") c[m] = toErr;
  }
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    errWrite(chunk as string, ...(rest as []))) as typeof process.stdout.write;
  return new WritableStream<Uint8Array>({
    write(chunk) {
      let off = 0;
      while (off < chunk.length) off += writeSync(1, chunk, off, chunk.length - off);
    },
  });
}

function mcpFor(cwd: string, servers: acp.McpServer[]): McpHandle {
  const fromClient = mcpConfigsFromAcp(servers);
  if (fromClient.skipped.length)
    console.error(
      `openseek acp: MCP servers not supported, skipped: ${fromClient.skipped.join(", ")}`,
    );
  const configs = sessionMcpConfigs(cwd, fromClient.configs, loadMcpConfig({ workspace: cwd }));
  if (configs.length === 0)
    return { router: undefined, ready: Promise.resolve(), close: async () => {} };
  const router = createMcpRouter(configs);
  const ready = router.connect().then(
    () => undefined,
    () => undefined,
  );
  return {
    router,
    ready,
    close: async () => {
      await Promise.race([ready, Bun.sleep(2000)]);
      await router.close();
    },
  };
}

export async function runAcpCli(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stderr.write(HELP);
    return 0;
  }
  const out = guardStdout();
  const info = buildInfo();
  const agent = new OpenSeekAcp({
    version: info.sha ? `${info.version}+${info.sha}` : info.version,
    loadConfig: (cwd) => {
      const c = loadCliConfig(cwd);
      return { provider: c.provider, model: c.model, apiKey: c.apiKey, baseURL: c.baseURL };
    },
    resolveProvider: (id) => getProvider(id) ?? defaultProvider(),
    tools: () => defaultToolRegistry().toMap(),
    run: runSession,
    agentsContext: loadAgentsContext,
    mcpFor,
    // web_fetch's prompt mode reads the model from these (agent_spawn, their other reader, is not offered in ACP).
    beforeRun: ({ provider, model, tools, apiKey, baseURL, cwd }) =>
      setAgentSpawnDeps({
        provider,
        model,
        tools,
        capability: provider.capability(model),
        apiKey,
        baseURL,
        cwd,
      }),
    // Same guard rails as `openseek serve`: writes and commands stay inside the session's workspace.
    toolPolicy: (cwd) =>
      combinePolicies(
        createPathPolicy(cwd, { writeRoots: [cwd] }),
        createCommandPolicy(cwd, { roots: [cwd] }),
      ),
    extraRunOptions: { lspRouter: getLspRouter() },
  });
  const conn = acpApp(agent).connect(acp.ndJsonStream(out, Bun.stdin.stream()));
  const stop = async () => {
    await agent.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  await conn.closed;
  await agent.close();
  return 0;
}
