// `openseek serve --http`: wires the configured provider and tools into the
// HTTP server so thread messages run real agent turns.

import { defaultProvider, getProvider, type loadConfig } from "@openseek/provider";
import { defaultThreadPolicy, type ServerConfig, startServer } from "@openseek/server";
import { defaultRegistry as defaultToolRegistry, setAgentSpawnDeps } from "@openseek/tool";
import type { ParsedArgv } from "./argv.ts";
import { missingApiKeyMessage, missingBaseURLMessage, providerRequiresApiKey, providerRequiresBaseURL } from "./provider-auth.ts";

export const THREAD_DIRECTIVE = [
  "You are serving an HTTP API thread. No human approves your tool calls or is",
  "watching while you work: do the requested work with your tools, then reply with",
  "the result. The client may continue the thread with another message.",
].join("\n");

type CliConfig = ReturnType<typeof loadConfig>;

/** Pure: everything `serve` will start with, given the config and environment. */
export function buildServeConfig(
  args: Pick<ParsedArgv, "port" | "host" | "provider" | "model" | "cors" | "maxSteps">,
  config: CliConfig,
  agentsCtx: string | null,
  workspace: string,
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const provider = getProvider(args.provider ?? config.provider) ?? defaultProvider();
  const model = args.model ?? config.model;
  const base: ServerConfig = {
    port: args.port,
    host: args.host,
    corsOrigins: args.cors ?? [],
    ...(env.OPENSEEK_SERVER_TOKEN ? { authToken: env.OPENSEEK_SERVER_TOKEN } : {}),
  };
  if (providerRequiresApiKey(provider) && !config.apiKey) return { ...base, agentUnavailable: missingApiKeyMessage(provider) };
  if (providerRequiresBaseURL(provider) && !config.baseURL) return { ...base, agentUnavailable: missingBaseURLMessage(provider) };
  return {
    ...base,
    agent: {
      provider,
      model,
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      tools: defaultToolRegistry().toMap(),
      cwd: workspace,
      maxSteps: args.maxSteps,
      system: [THREAD_DIRECTIVE, ...(agentsCtx ? [agentsCtx] : [])],
      toolPolicy: defaultThreadPolicy(workspace),
    },
  };
}

export async function runServe(
  args: ParsedArgv,
  config: CliConfig,
  agentsCtx: string | null,
  workspace: string,
): Promise<{ exitCode: number }> {
  if (!args.serveHttp) {
    console.error("error: only --http transport supported (try `openseek serve --http`)");
    return { exitCode: 2 };
  }
  const cfg = buildServeConfig(args, config, agentsCtx, workspace);
  if (cfg.agent) {
    const a = cfg.agent;
    // agent_spawn sub-agents run in-process and must stay under the same policy.
    setAgentSpawnDeps({
      provider: a.provider,
      model: a.model,
      tools: a.tools,
      capability: a.provider.capability(a.model),
      apiKey: a.apiKey,
      baseURL: a.baseURL,
      cwd: a.cwd,
      toolPolicy: a.toolPolicy,
    });
  }
  let handle: ReturnType<typeof startServer>;
  try {
    handle = startServer(cfg);
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 2 };
  }
  console.log(`[openseek] HTTP/SSE server listening on http://${handle.host}:${handle.port}`);
  if (cfg.agent) {
    console.log(`  agent: ${cfg.agent.provider.id}/${cfg.agent.model}, tools write inside ${cfg.agent.cwd}, no OS sandbox`);
  } else {
    console.log(`  agent turns disabled: ${cfg.agentUnavailable}`);
  }
  console.log("  POST /v1/threads");
  console.log("  POST /v1/threads/:id/messages   (SSE)");
  console.log("  GET  /v1/usage?group_by=day|model|provider|thread");
  console.log("  GET  /healthz");
  return await new Promise((resolve) => {
    const shutdown = async () => {
      await handle.stop();
      resolve({ exitCode: 0 });
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  });
}
