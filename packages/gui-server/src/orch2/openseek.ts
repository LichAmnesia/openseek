// The `openseek` provider as the upstream client sees it: one ServerProvider entry (models
// from the user's openseek config) and a TurnRunner that runs turns in-process through
// openseek's runSession with the built-in tools, reporting text, reasoning and tool calls
// as they happen. Nobody approves tool calls yet, so the workspace policy bounds them:
// writes and commands stay inside the thread's folder, as in `openseek serve`.
import { GOAL_SLASH_COMMAND } from "./goals.ts";
import {
  defaultProvider,
  getProvider,
  type LLMProvider,
  loadConfig,
  type OpenSeekMessage,
} from "@openseek/provider";
// The session loop and the tool registry load with the first OpenSeek turn: a server whose
// threads use other agents (or none yet) never holds them.
import type { runSession, SessionState } from "@openseek/session";
import type { AnyTool, ToolMode } from "@openseek/tool";

import type { NativeMcpServer } from "../../../cli/src/agent/native/types.ts";
import { type McpConnectionPool, mcpToolCatalog, poolRouter } from "./mcpClient.ts";
import type { TurnRunner } from "./dispatcher.ts";
import { openseekApprovalHook } from "./openseekApprovals.ts";
import type { Json, RunUsage } from "./store.ts";
import type { ToolOutcome } from "./toolItems.ts";

export const DEFAULT_MODEL_ID = "default";

/** Tools that wait on a human or switch modes: nobody answers them from the GUI yet. */
const EXCLUDED_TOOLS = new Set([
  "ask_user_question",
  "enter_plan_mode",
  "exit_plan_mode",
  "enter_worktree",
  "exit_worktree",
]);
const MAX_STEPS = 100;

export const OPENSEEK_INSTANCE_ID = "openseek";

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

/** A turn's AI SDK usage (summed over its steps) in the Usage page's token channels. */
export function runUsage(model: string, usage: Record<string, unknown>): RunUsage {
  const details = (usage.inputTokenDetails ?? {}) as Record<string, unknown>;
  const outputDetails = (usage.outputTokenDetails ?? {}) as Record<string, unknown>;
  const input = count(usage.inputTokens);
  const cached = count(details.cacheReadTokens ?? usage.cachedInputTokens);
  const created = count(details.cacheWriteTokens ?? usage.cacheCreationInputTokens);
  return {
    model,
    uncachedInputTokens: Math.max(0, input - cached - created),
    cachedInputTokens: cached,
    cacheCreationTokens: created,
    outputTokens: count(usage.outputTokens),
    reasoningTokens: count(outputDetails.reasoningTokens ?? usage.reasoningTokens),
  };
}

export interface OpenseekBackend {
  readonly runner: TurnRunner;
  /** Wire `ServerProvider` entries for `ServerConfig.providers`. */
  readonly providers: () => Json[];
  /** The selection new threads start with. */
  readonly defaultModelSelection: Json;
  /** One tool-free completion with the default model (commit messages, titles); null on failure. */
  readonly complete: (prompt: string, signal?: AbortSignal, model?: string) => Promise<string | null>;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value;

export interface OpenseekBackendOptions {
  /** Tool registry; defaults to openseek's built-in tools minus the human-in-the-loop ones. */
  readonly tools?: Map<string, AnyTool>;
  /** Swaps the session loop (tests). */
  readonly run?: typeof runSession;
  readonly provider?: LLMProvider;
  /** The stored file behind a chat attachment id. */
  readonly attachmentPath?: (attachmentId: string) => string | null;
  /** A thread's MCP servers from Settings → Tools, for the `mcp` tools; with the pool that reaches them. */
  readonly mcp?: { readonly serversFor: (threadId: string) => NativeMcpServer[]; readonly pool: McpConnectionPool };
}

/**
 * openseek's messages carry text only, so attachments reach the model as their paths on disk:
 * the agent opens what it needs with its read tools, as upstream does for files.
 */
export function withAttachmentPaths(
  text: string,
  attachments: ReadonlyArray<Record<string, unknown>> | undefined,
  pathOf: ((attachmentId: string) => string | null) | undefined,
): string {
  const lines = (attachments ?? []).flatMap((attachment) => {
    const path = pathOf?.(String(attachment.id ?? ""));
    return path ? [`- ${String(attachment.name ?? "attachment")} (${String(attachment.mimeType ?? "")}): ${path}`] : [];
  });
  return lines.length === 0 ? text : `${text}\n\nAttached files:\n${lines.join("\n")}`;
}

const SETUP_HINT =
  "Run `openseek local` in a terminal to use a local model (vLLM, Ollama, LM Studio, SGLang, llama.cpp), or `openseek setup` for a cloud provider, then restart OpenSeek.";

export function openseekBackend(options: OpenseekBackendOptions = {}): OpenseekBackend {
  const config = loadConfig();
  const envProvider = nonEmpty(Bun.env.OPENSEEK_GUI_LLM_PROVIDER);
  const provider: LLMProvider | undefined =
    options.provider ??
    (envProvider === undefined ? (getProvider(config.provider) ?? defaultProvider()) : getProvider(envProvider));
  const defaultModel = nonEmpty(Bun.env.OPENSEEK_GUI_MODEL) ?? config.model;
  const apiKey = nonEmpty(Bun.env.OPENSEEK_GUI_API_KEY) ?? nonEmpty(config.apiKey);
  const baseURL = nonEmpty(Bun.env.OPENSEEK_GUI_BASE_URL) ?? nonEmpty(config.baseURL);
  let tools = options.tools;
  const loadTools = async () =>
    (tools ??= new Map(
      [...(await import("@openseek/tool")).defaultRegistry().toMap()].filter(([name]) => !EXCLUDED_TOOLS.has(name)),
    ));

  const runner: TurnRunner = {
    async run(request) {
      if (!provider) return { status: "failed", error: `Unknown provider "${envProvider}".` };
      const model =
        request.model === DEFAULT_MODEL_ID && defaultModel ? defaultModel : request.model;
      const earlier: OpenSeekMessage[] = Array.isArray(request.wire)
        ? (request.wire as OpenSeekMessage[])
        : request.history.map((message) => ({
            role: message.role,
            content: [{ type: "text", text: message.text }],
          }));
      const servers = options.mcp?.serversFor(request.threadId) ?? [];
      const mcpRouter = servers.length > 0 && options.mcp ? poolRouter(options.mcp.pool, servers) : undefined;
      // The agent learns the servers' tools once, and again when they change.
      const catalog = options.mcp && servers.length > 0 ? await mcpToolCatalog(options.mcp.pool, servers) : "";
      const userText = withAttachmentPaths(request.text, request.attachments, options.attachmentPath);
      const known = catalog === "" || JSON.stringify(earlier).includes(JSON.stringify(catalog).slice(1, -1));
      let wire: OpenSeekMessage[] = [
        ...earlier,
        {
          role: "user",
          content: [{ type: "text", text: known ? userText : `${catalog}\n\n${userText}` }],
        },
      ];
      const mode: ToolMode = request.interactionMode === "plan" ? "plan" : "agent";
      const state: SessionState = {
        messages: wire,
        mode,
        reasoningEffort: "off",
        model,
        provider: provider.id,
      };
      const cwd = request.cwd ?? process.cwd();
      const approveToolCall = openseekApprovalHook(request.runtimeMode, request.requestApproval);
      let failure: string | null = null;
      let cancelled = false;
      const session = await import("@openseek/session");
      const run = options.run ?? session.runSession;
      for await (const ev of run(state, {
        provider,
        model,
        tools: await loadTools(),
        capability: provider.capability(model),
        signal: request.signal,
        cwd,
        maxSteps: MAX_STEPS,
        ...(mcpRouter ? { mcpRouter } : {}),
        ...(approveToolCall ? { approveToolCall } : {}),
        toolPolicy: session.combinePolicies(
          session.createPathPolicy(cwd, { writeRoots: [cwd] }),
          session.createCommandPolicy(cwd, { roots: [cwd] }),
        ),
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(baseURL === undefined ? {} : { baseURL }),
      })) {
        switch (ev.type) {
          case "text-delta":
            request.onText(ev.delta);
            break;
          case "thinking-delta":
            request.onReasoning?.(ev.delta);
            break;
          case "tool-call":
            request.onToolCall?.(ev.call);
            break;
          case "tool-result":
            request.onToolResult?.({
              id: ev.result.id,
              name: ev.result.name,
              result: ev.result.result as ToolOutcome,
            });
            break;
          case "assistant-turn":
            wire = [...wire, ...ev.messages];
            request.onWire?.(wire);
            break;
          case "error":
            failure = ev.err instanceof Error ? ev.err.message : String(ev.err);
            break;
          case "cancelled":
            cancelled = true;
            break;
          case "turn-end":
            if (ev.usage) request.onUsage?.(runUsage(model, ev.usage as unknown as Record<string, unknown>));
            break;
          default:
            break;
        }
      }
      if (failure !== null) return { status: "failed", error: failure };
      return cancelled ? { status: "cancelled" } : { status: "completed" };
    },
  };

  const models = (): Json[] => {
    const seen = new Set<string>();
    const out: Json[] = [];
    const add = (slug: string | undefined, name: string) => {
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      out.push({ slug, name, isCustom: false, capabilities: null });
    };
    add(DEFAULT_MODEL_ID, defaultModel ? `Default (${defaultModel})` : "Default");
    add(defaultModel, defaultModel ?? "");
    return out;
  };

  const complete = async (prompt: string, signal?: AbortSignal, chosen?: string): Promise<string | null> => {
    if (!provider) return null;
    const model = chosen ?? defaultModel ?? provider.defaultModel;
    const state: SessionState = {
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      mode: "agent",
      reasoningEffort: "off",
      model,
      provider: provider.id,
    };
    let text = "";
    const run = options.run ?? (await import("@openseek/session")).runSession;
    for await (const ev of run(state, {
      provider,
      model,
      tools: new Map(),
      capability: provider.capability(model),
      signal: signal ?? new AbortController().signal,
      cwd: process.cwd(),
      maxSteps: 1,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseURL === undefined ? {} : { baseURL }),
    })) {
      if (ev.type === "text-delta") text += ev.delta;
      if (ev.type === "error") return null;
    }
    return text.trim() || null;
  };

  // A fresh install has no ~/.openseek/config.toml: the built-in cloud default then has no key,
  // so say how to set a model up instead of showing a ready provider whose first turn fails.
  const setupState = (): Json => {
    if (provider === undefined) {
      return { status: "error", auth: { status: "unknown" }, message: SETUP_HINT };
    }
    if (provider.requiresApiKey !== false && apiKey === undefined) {
      return {
        status: "warning",
        auth: { status: "unauthenticated" },
        message: `No API key for ${provider.id}. ${SETUP_HINT}`,
      };
    }
    if (provider.requiresBaseURL === true && baseURL === undefined) {
      return { status: "warning", auth: { status: "unknown" }, message: `${provider.id} needs a base URL. ${SETUP_HINT}` };
    }
    return { status: "ready", auth: { status: "authenticated" } };
  };

  return {
    runner,
    complete,
    defaultModelSelection: { instanceId: OPENSEEK_INSTANCE_ID, model: DEFAULT_MODEL_ID },
    providers: () => [
      {
        instanceId: OPENSEEK_INSTANCE_ID,
        driver: "openseek",
        displayName: "OpenSeek",
        enabled: true,
        installed: provider !== undefined,
        version: null,
        ...setupState(),
        checkedAt: new Date().toISOString(),
        models: models(),
        slashCommands: [GOAL_SLASH_COMMAND],
      },
    ],
  };
}
