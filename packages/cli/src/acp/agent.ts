// `openseek acp`: OpenSeek as an Agent Client Protocol (v1) agent, so ACP clients such as T3 Code or Zed can run
// it with the user's configured provider (by default a local vLLM model).
//
// One process serves many sessions. Each session keeps its own history, mode (agent / plan / yolo), model, reasoning
// effort and MCP servers (the workspace's config plus the ones the client passes); a prompt runs one `runSession`
// turn and streams text, thinking, tool calls and results back as `session/update` notifications. Tools that need
// approval ask the client through `session/request_permission`. Prompts on one session run one at a time.

import { statSync } from "node:fs";
import * as acp from "@agentclientprotocol/sdk";
import type { LLMProvider, OpenSeekMessage } from "@openseek/provider";
import type {
  ReasoningEffort,
  RunOptions,
  SessionState,
  StreamEvent,
  ToolApprovalRequest,
  ToolPolicy,
} from "@openseek/session";
import type { AnyTool, ToolContext, ToolMode } from "@openseek/tool";
import { userMessage } from "../wire.ts";
import {
  approvalKey,
  planEntries,
  promptText,
  toolKind,
  toolLocations,
  toolResultContent,
  toolTitle,
} from "./convert.ts";

export interface AcpConfig {
  provider: string;
  model: string;
  apiKey?: string | undefined;
  baseURL?: string | undefined;
}

export interface McpHandle {
  router: ToolContext["mcp"];
  ready: Promise<unknown>;
  close: () => Promise<void>;
}

export interface AcpDeps {
  name?: string;
  version: string;
  /** The user's openseek config for a workspace. */
  loadConfig: (cwd: string) => AcpConfig;
  resolveProvider: (id: string) => LLMProvider;
  /** Every tool; the agent removes the ones an ACP session cannot use. */
  tools: () => Map<string, AnyTool>;
  run: (state: SessionState, opts: RunOptions) => AsyncGenerator<StreamEvent, void, void>;
  /** Project instructions (AGENTS.md) for a workspace, or null. */
  agentsContext: (cwd: string) => string | null;
  /** MCP servers for one session: the workspace's config plus the client's servers. */
  mcpFor?: (cwd: string, servers: acp.McpServer[]) => McpHandle;
  /** Called before each run with that run's model and tools (process-wide tool settings such as web_fetch's). */
  beforeRun?: (s: {
    provider: LLMProvider;
    model: string;
    tools: Map<string, AnyTool>;
    apiKey?: string | undefined;
    baseURL?: string | undefined;
    cwd: string;
  }) => void;
  /** Guard rails checked before every tool call, in every mode (yolo included). */
  toolPolicy?: (cwd: string) => ToolPolicy;
  extraRunOptions?: Partial<RunOptions>;
  newId?: () => string;
  maxSteps?: number;
}

/**
 * Tools an ACP session cannot honour: interactive-only ones (the client has its own question and mode UI, worktrees
 * would move the session cwd) and agent_spawn, whose child agents run outside this session's approvals and mode.
 */
export const ACP_EXCLUDED_TOOLS = new Set([
  "ask_user_question",
  "enter_plan_mode",
  "exit_plan_mode",
  "enter_worktree",
  "exit_worktree",
  "agent_spawn",
]);
/** Tools marked "auto" in OpenSeek whose effects are unknown here (MCP servers, a browser): they ask in ACP. */
export const ACP_ASK_TOOLS = new Set(["mcp", "mcp_auth", "web_browser"]);
const DEFAULT_MAX_STEPS = 100;

const MODES: acp.SessionMode[] = [
  {
    id: "agent",
    name: "Agent",
    description: "Edits, commands and other side effects ask for approval",
  },
  {
    id: "plan",
    name: "Plan",
    description: "Read-only: explore and propose; only tools without side effects",
  },
  {
    id: "yolo",
    name: "YOLO",
    description: "Runs every tool without asking (workspace guard rails still apply)",
  },
];
const EFFORTS: ReasoningEffort[] = ["off", "high", "max"];

interface Session {
  id: string;
  cwd: string;
  history: OpenSeekMessage[];
  mode: ToolMode;
  provider: LLMProvider;
  model: string;
  apiKey?: string | undefined;
  baseURL?: string | undefined;
  effort: ReasoningEffort;
  /** Tools the user chose "always allow" for in this session. */
  alwaysAllow: Set<string>;
  /** The prompt in flight: its abort controller and completion. */
  pending: { ctl: AbortController; done: Promise<unknown> } | null;
  /** Prompt counter: tool call ids sent to the client are `<turn>:<model id>`, unique within the session. */
  turn: number;
  mcp: McpHandle | null;
}

export class OpenSeekAcp {
  private sessions = new Map<string, Session>();
  constructor(private deps: AcpDeps) {}

  initialize(_p: acp.InitializeRequest): acp.InitializeResponse {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: true },
        sessionCapabilities: { close: {} },
      },
      agentInfo: {
        name: this.deps.name ?? "openseek",
        title: "OpenSeek",
        version: this.deps.version,
      },
      authMethods: [],
    };
  }

  async newSession(p: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    if (!p.cwd.startsWith("/"))
      throw acp.RequestError.invalidParams(
        { cwd: p.cwd },
        `cwd must be an absolute path: ${p.cwd}`,
      );
    let isDir = false;
    try {
      isDir = statSync(p.cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir)
      throw acp.RequestError.invalidParams({ cwd: p.cwd }, `cwd is not a directory: ${p.cwd}`);
    const cfg = this.deps.loadConfig(p.cwd);
    const provider = this.deps.resolveProvider(cfg.provider);
    const id = this.deps.newId?.() ?? crypto.randomUUID();
    const ctx = this.deps.agentsContext(p.cwd);
    const s: Session = {
      id,
      cwd: p.cwd,
      history: ctx ? [{ role: "system", content: [{ type: "text", text: ctx }] }] : [],
      mode: "agent",
      provider,
      model: cfg.model || provider.defaultModel,
      apiKey: cfg.apiKey,
      baseURL: cfg.baseURL,
      effort: "off",
      alwaysAllow: new Set(),
      pending: null,
      turn: 0,
      mcp: this.deps.mcpFor ? this.deps.mcpFor(p.cwd, p.mcpServers ?? []) : null,
    };
    this.sessions.set(id, s);
    return {
      sessionId: id,
      modes: { currentModeId: s.mode, availableModes: MODES },
      configOptions: this.configOptions(s),
    };
  }

  setMode(p: acp.SetSessionModeRequest): acp.SetSessionModeResponse {
    const s = this.session(p.sessionId);
    if (!MODES.some((m) => m.id === p.modeId))
      throw acp.RequestError.invalidParams({ modeId: p.modeId }, `unknown mode ${p.modeId}`);
    s.mode = p.modeId as ToolMode;
    return {};
  }

  setConfigOption(p: acp.SetSessionConfigOptionRequest): acp.SetSessionConfigOptionResponse {
    const s = this.session(p.sessionId);
    const value = String((p as { value?: unknown }).value ?? "");
    if (p.configId === "model") {
      const known = this.models(s).map((m) => m.value);
      if (!known.includes(value))
        throw acp.RequestError.invalidParams({ value }, `unknown model ${value}`);
      s.model = value;
    } else if (p.configId === "effort") {
      if (!EFFORTS.includes(value as ReasoningEffort))
        throw acp.RequestError.invalidParams({ value }, `unknown effort ${value}`);
      s.effort = value as ReasoningEffort;
    } else {
      throw acp.RequestError.invalidParams(
        { configId: p.configId },
        `unknown option ${p.configId}`,
      );
    }
    return { configOptions: this.configOptions(s) };
  }

  cancel(p: acp.CancelNotification): void {
    this.sessions.get(p.sessionId)?.pending?.ctl.abort();
  }

  async closeSession(p: { sessionId: string }): Promise<Record<string, never>> {
    const s = this.sessions.get(p.sessionId);
    if (!s) return {};
    this.sessions.delete(p.sessionId);
    s.pending?.ctl.abort();
    await s.pending?.done.catch(() => {});
    await s.mcp?.close();
    return {};
  }

  async prompt(
    p: acp.PromptRequest,
    cx: acp.AgentContext,
    signal?: AbortSignal,
  ): Promise<acp.PromptResponse> {
    const s = this.session(p.sessionId);
    // One prompt at a time per session. The new prompt claims the slot at once (so session/cancel and any later
    // prompt reach IT), cancels the one before, and starts only after that one finished, so the history it continues
    // from includes everything the earlier turns did.
    const prev = s.pending;
    const ctl = new AbortController();
    prev?.ctl.abort();
    const done: Promise<acp.PromptResponse> = (async () => {
      if (prev) await prev.done.catch(() => {});
      if (ctl.signal.aborted || signal?.aborted) {
        // Cancelled before it started: keep the message (the client shows it as sent) with a short reply.
        if (this.sessions.has(s.id)) {
          s.history = [
            ...s.history,
            userMessage(promptText(p.prompt)),
            {
              role: "assistant",
              content: [{ type: "text", text: "[turn cancelled before it started]" }],
            },
          ];
        }
        return { stopReason: "cancelled" };
      }
      return this.turn(s, p, cx, ctl, signal);
    })();
    s.pending = { ctl, done };
    try {
      return await done;
    } finally {
      if (s.pending?.ctl === ctl) s.pending = null;
    }
  }

  private async turn(
    s: Session,
    p: acp.PromptRequest,
    cx: acp.AgentContext,
    ctl: AbortController,
    signal?: AbortSignal,
  ): Promise<acp.PromptResponse> {
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    s.turn += 1;
    const turnNo = s.turn;
    const acpId = (id: string) => `${turnNo}:${id}`;
    const update = (u: acp.SessionUpdate) =>
      cx.notify(acp.methods.client.session.update, { sessionId: s.id, update: u });
    const announced = new Set<string>(); // tool calls the client has been told about
    const open = new Set<string>(); // ... and that have no final status yet
    const history = [...s.history, userMessage(promptText(p.prompt))];
    const before = history.length;
    const maxSteps = this.deps.maxSteps ?? DEFAULT_MAX_STEPS;

    const announce = async (
      id: string,
      name: string,
      input: unknown,
      status: "pending" | "in_progress",
    ) => {
      if (announced.has(id)) return;
      announced.add(id);
      open.add(id);
      await update({
        sessionUpdate: "tool_call",
        toolCallId: acpId(id),
        title: toolTitle(name, input),
        kind: toolKind(name),
        status,
        rawInput: input,
        locations: toolLocations(name, input, s.cwd),
      });
    };
    const aborted = new Promise<false>((r) => {
      if (ctl.signal.aborted) r(false);
      else ctl.signal.addEventListener("abort", () => r(false), { once: true });
    });
    const approve = async (req: ToolApprovalRequest): Promise<boolean> => {
      if (ctl.signal.aborted) return false;
      await announce(req.id, req.name, req.input, "pending");
      const key = approvalKey(req.name, req.input);
      let ok = s.alwaysAllow.has(key);
      if (!ok) {
        const asked = cx
          .request(
            acp.methods.client.session.requestPermission,
            {
              sessionId: s.id,
              toolCall: {
                toolCallId: acpId(req.id),
                title: toolTitle(req.name, req.input),
                kind: toolKind(req.name),
                status: "pending",
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                {
                  optionId: "always",
                  name: `Always allow ${key.startsWith("mcp:") ? key.slice(4) : req.name} in this session`,
                  kind: "allow_always",
                },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            },
            { cancellationSignal: ctl.signal },
          ) // the client closes its dialog when the turn is cancelled
          .then(
            (res) => {
              const o = (res as { outcome?: { outcome?: string; optionId?: string } } | null)
                ?.outcome;
              if (o?.outcome !== "selected") return false;
              if (o.optionId === "always") s.alwaysAllow.add(key);
              return o.optionId === "allow" || o.optionId === "always";
            },
            () => false,
          );
        // A cancelled turn never runs a tool, even if the permission answer arrives later.
        ok = await Promise.race([asked, aborted]);
      }
      if (!ok || ctl.signal.aborted) return false;
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: acpId(req.id),
        status: "in_progress",
      });
      return true;
    };

    let failure: unknown = null;
    let cancelled = false;
    let steps = 0;
    let last: "tool" | "text" | null = null;
    let prevEvent = "";
    let tools = new Map<string, AnyTool>();
    /** Will runSession ask before running this tool? (agent mode, a non-auto tool, not always-allowed) */
    const needsApproval = (name: string, input: unknown) =>
      s.mode === "agent" &&
      tools.get(name)?.permission !== "auto" &&
      !s.alwaysAllow.has(approvalKey(name, input));
    try {
      const allTools = this.deps.tools();
      tools = new Map(
        [...allTools]
          // MCP servers and the browser can do anything: never in plan mode, and ask first in agent mode.
          .map(([name, t]): [string, AnyTool] => [
            name,
            ACP_ASK_TOOLS.has(name) ? ({ ...t, permission: "ask" } as AnyTool) : t,
          ])
          .filter(
            ([name, t]) =>
              !ACP_EXCLUDED_TOOLS.has(name) && (s.mode !== "plan" || t.permission === "auto"),
          ),
      );
      this.deps.beforeRun?.({
        provider: s.provider,
        model: s.model,
        tools,
        apiKey: s.apiKey,
        baseURL: s.baseURL,
        cwd: s.cwd,
      });
      if (s.mcp) await Promise.race([s.mcp.ready, Bun.sleep(3000)]);
      const state: SessionState = {
        messages: history,
        mode: s.mode,
        reasoningEffort: s.effort,
        model: s.model,
        provider: s.provider.id,
      };
      const policy = this.deps.toolPolicy?.(s.cwd);
      for await (const ev of this.deps.run(state, {
        provider: s.provider,
        model: s.model,
        tools,
        capability: s.provider.capability(s.model),
        apiKey: s.apiKey,
        baseURL: s.baseURL,
        cwd: s.cwd,
        signal: ctl.signal,
        reasoningEffort: s.effort,
        approveToolCall: approve,
        keepCompletedOnError: true,
        maxSteps,
        ...(policy ? { toolPolicy: policy } : {}),
        ...(s.mcp?.router ? { mcpRouter: s.mcp.router } : {}),
        ...this.deps.extraRunOptions,
      })) {
        const thisEvent = ev.type;
        switch (ev.type) {
          case "text-delta":
            if (ev.delta) {
              last = "text";
              await update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: ev.delta },
              });
            }
            break;
          case "thinking-delta":
            if (ev.delta)
              await update({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: ev.delta },
              });
            break;
          case "tool-call": {
            const { id, name, input } = ev.call;
            if (prevEvent !== "tool-call") steps += 1; // a new batch of tool calls = a new model step
            last = "tool";
            await announce(id, name, input, needsApproval(name, input) ? "pending" : "in_progress");
            if (name === "todo_write") {
              const entries = planEntries(input);
              if (entries) await update({ sessionUpdate: "plan", entries }); // [] clears the client's plan
            }
            break;
          }
          case "tool-result": {
            last = "tool";
            const { status, content } = toolResultContent(ev.result.result, s.cwd);
            open.delete(ev.result.id);
            await update({
              sessionUpdate: "tool_call_update",
              toolCallId: acpId(ev.result.id),
              status,
              content,
            });
            break;
          }
          case "assistant-turn":
            history.push(...ev.messages);
            break;
          case "error":
            failure = ev.err;
            break;
          case "cancelled":
            cancelled = true;
            break;
          default:
            break;
        }
        if (thisEvent !== "thinking-delta") prevEvent = thisEvent;
      }
    } catch (e) {
      if (!ctl.signal.aborted) failure = e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Every tool call shown to the client gets a final status (v1 has no "cancelled" tool status).
      for (const id of open)
        await update({
          sessionUpdate: "tool_call_update",
          toolCallId: acpId(id),
          status: "failed",
        }).catch(() => {});
    }
    const stopped = cancelled || ctl.signal.aborted;
    const msg = failure ? (failure instanceof Error ? failure.message : String(failure)) : "";
    // Keep what the model and tools already did; a turn with no assistant reply gets a short one, so the history
    // still alternates user / assistant for chat templates that require it.
    if (!history.slice(before).some((m) => m.role === "assistant")) {
      const note = stopped
        ? "[turn cancelled before a reply]"
        : failure
          ? `[turn failed: ${msg.slice(0, 300)}]`
          : "[no reply]";
      history.push({ role: "assistant", content: [{ type: "text", text: note }] });
    }
    if (this.sessions.has(s.id)) s.history = history;
    if (stopped) return { stopReason: "cancelled" };
    if (failure)
      throw acp.RequestError.internalError(
        { provider: s.provider.id, model: s.model },
        msg.slice(0, 2000),
      );
    // The run stops after maxSteps model steps; if the last one still called tools, the task was cut off.
    if (last === "tool" && steps >= maxSteps) return { stopReason: "max_turn_requests" };
    return { stopReason: "end_turn" };
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.closeSession({ sessionId: id })));
  }

  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw acp.RequestError.sessionNotFound(id);
    return s;
  }

  private models(s: Session): { value: string; name: string }[] {
    const list = (s.provider.availableModels ?? []).map((m) => ({
      value: m.id,
      name: (m as { label?: string; name?: string }).label ?? (m as { name?: string }).name ?? m.id,
    }));
    if (!list.some((m) => m.value === s.model)) list.unshift({ value: s.model, name: s.model });
    return list;
  }

  private configOptions(s: Session): acp.SessionConfigOption[] {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: s.model,
        options: this.models(s),
      },
      {
        id: "effort",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: s.effort,
        options: EFFORTS.map((e) => ({
          value: e,
          name: e === "off" ? "Off" : e === "high" ? "High" : "Max",
        })),
      },
    ];
  }
}

/** The ACP app: wire the handlers. `connect(stream)` serves a client. */
export function acpApp(agent: OpenSeekAcp): acp.AgentApp {
  return acp
    .agent({ name: "openseek" })
    .onRequest("initialize", (c) => agent.initialize(c.params))
    .onRequest("authenticate", () => ({}))
    .onRequest("session/new", (c) => agent.newSession(c.params))
    .onRequest("session/set_mode", (c) => agent.setMode(c.params))
    .onRequest("session/set_config_option", (c) => agent.setConfigOption(c.params))
    .onRequest("session/prompt", (c) => agent.prompt(c.params, c.client, c.signal))
    .onRequest("session/close", (c) => agent.closeSession(c.params))
    .onNotification("session/cancel", (c) => agent.cancel(c.params));
}
