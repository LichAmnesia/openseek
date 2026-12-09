// ACP adapter: any Agent Client Protocol agent over stdio (grok `agent stdio`, agy `acp`, or one the user lists in
// ~/.openseek/acp-agents.json). One agent process per worker turn; a follow-up resumes the agent's session.
//
// Permissions: the agent asks us (session/request_permission) and we answer from the run's policy — edits only inside
// the cwd and the stage's write scope, no edits at all on read-only stages, no deletes/moves under the no-delete rule.
// Shell commands the agent runs are NOT sandboxed here (ACP has no sandbox contract); the reported files are still
// checked by the runner. We advertise no fs/terminal capabilities, so the agent uses its own tools.

import { isAbsolute, relative, resolve } from "node:path";
import { checkCommand, outsideWritePaths } from "@openseek/session";
import { RpcClient } from "./jsonrpc.ts";
import { type AgentProc, procEvent, realSpawnAgent, type SpawnAgent } from "./proc.ts";
import { acpAgents } from "./spec.ts";
import type {
  NativeMcpServer,
  NativeAdapter,
  NativeApprovalRequest,
  NativeSpec,
  NativeUsage,
  TurnInput,
  TurnResult,
  TurnSink,
} from "./types.ts";

const INIT_TIMEOUT_MS = 90_000;
const WRITE_KINDS = new Set(["edit", "delete", "move"]);

interface PermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}
interface ToolCallRef {
  toolCallId?: string;
  kind?: string;
  title?: string;
  locations?: { path?: string }[];
  rawInput?: unknown;
}

/** The shell command an `execute` tool call wants to run, when the agent says it. */
export function acpCommand(tool: ToolCallRef): string | null {
  const raw = (tool.rawInput ?? {}) as Record<string, unknown>;
  for (const k of ["command", "cmd", "commandLine", "script"]) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) return v;
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string"))
      return (v as string[]).join(" ");
  }
  return null;
}

/** Every path a tool call names: ACP `locations`, plus path-like fields of rawInput (grok puts writes there). */
export function acpPaths(tool: ToolCallRef): string[] {
  const out = (tool.locations ?? [])
    .map((l) => l.path)
    .filter((x): x is string => typeof x === "string" && x.length > 0);
  const raw = tool.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/path|file|dest|target/i.test(k) || /content|text|description/i.test(k)) continue;
      if (typeof v === "string" && v) out.push(v);
      else if (Array.isArray(v)) for (const x of v) if (typeof x === "string" && x) out.push(x);
    }
  }
  return [...new Set(out)];
}

function outside(raw: string, input: Pick<TurnInput, "cwd" | "policy">): string | null {
  const abs = resolve(input.cwd, raw);
  const rel = relative(input.cwd, abs);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    return `outside the working directory: ${raw}`;
  const wp = input.policy.writePaths;
  if (wp?.length && outsideWritePaths(abs, input.cwd, wp)) return `outside the write scope: ${rel}`;
  return null;
}

/**
 * Why a tool call must be refused under the run's policy, or null to allow it.
 * - edit/delete/move: never on read-only stages, only with paths inside cwd ∩ write scope, no delete/move under
 *   no-delete; a path-less write is refused (it cannot be checked).
 * - execute: OpenSeek's command policy (built-in rules, no-delete, denyCommands) on the command the agent names;
 *   a command it does not name is refused while any opt-in rule or deny glob is active.
 * - anything else that names a path outside the cwd is refused.
 */
export function acpRefusal(
  tool: ToolCallRef,
  input: Pick<TurnInput, "cwd" | "policy">,
): string | null {
  const kind = tool.kind ?? "other";
  const p = input.policy;
  const readOnly = Array.isArray(p.writePaths) && p.writePaths.length === 0;
  const paths = acpPaths(tool);
  if (WRITE_KINDS.has(kind)) {
    if (readOnly) return "read-only stage";
    if ((kind === "delete" || kind === "move") && (p.enableRules ?? []).includes("no-delete"))
      return "no-delete rule";
    if (!paths.length) return "write without a path";
    for (const raw of paths) {
      const why = outside(raw, input);
      if (why) return why;
    }
    return null;
  }
  if (kind === "execute") {
    const cmd = acpCommand(tool);
    if (cmd === null)
      return p.enableRules?.length || p.denyCommands?.length
        ? "command not named, so the command policy cannot check it"
        : null;
    const hit = checkCommand(cmd, {
      cwd: input.cwd,
      ...(p.allowRules ? { allowRules: p.allowRules } : {}),
      ...(p.enableRules ? { enableRules: p.enableRules } : {}),
      ...(p.denyCommands ? { denyCommands: p.denyCommands } : {}),
    });
    return hit ? hit.message : null;
  }
  if (kind === "read" || kind === "search" || kind === "think" || kind === "fetch") return null;
  for (const raw of paths) {
    const abs = resolve(input.cwd, raw);
    const rel = relative(input.cwd, abs);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
      return `${kind} outside the working directory: ${raw}`;
  }
  return null;
}

/** Pick the option of the wanted kind: prefer *_once so nothing persists in the agent's settings. */
/** What a person is asked for a permission request, or null when it needs no yes in the turn's approval mode. */
export function acpApprovalAsk(tool: ToolCallRef, input: Pick<TurnInput, "approvals">): NativeApprovalRequest | null {
  if (!input.approvals) return null;
  const kind = String(tool.kind ?? "");
  if (kind === "read" || kind === "search" || kind === "think" || kind === "fetch") return null;
  const edit = kind === "edit" || kind === "delete" || kind === "move";
  if (edit && input.approvals.ask === "commands") return null;
  const path = tool.locations?.map((l) => l.path).find((p) => typeof p === "string");
  if (kind === "execute") return { kind: "command", prompt: acpCommand(tool) ?? String(tool.title ?? "a command") };
  if (edit) return { kind: "file-change", prompt: path ?? String(tool.title ?? "files") };
  return { kind: "permission", prompt: String(tool.title ?? kind ?? "an action") };
}

export function pickOption(options: PermissionOption[], allow: boolean): string | null {
  const order = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const k of order) {
    const o = options.find((x) => x.kind === k);
    if (o) return o.optionId;
  }
  return null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** ACP usage (PromptResponse.usage / usage_update), camelCase or snake_case. */
export function acpUsage(u: Record<string, unknown> | undefined): NativeUsage | null {
  if (!u || typeof u !== "object") return null;
  const g = (...keys: string[]) => {
    for (const k of keys) if (num(u[k]) !== null) return num(u[k]);
    return null;
  };
  const r: NativeUsage = {
    input: g("inputTokens", "input_tokens", "promptTokens"),
    output: g("outputTokens", "output_tokens", "completionTokens"),
    reasoning: g("thoughtTokens", "reasoningTokens", "reasoning_tokens"),
    cacheRead: g("cachedReadTokens", "cacheReadTokens", "cached_read_tokens", "cache_read_tokens"),
    cacheWrite: g(
      "cacheCreationTokens",
      "cachedWriteTokens",
      "cacheWriteTokens",
      "cached_write_tokens",
      "cache_write_tokens",
    ),
  };
  return Object.values(r).some((v) => v !== null) ? r : null;
}

export function acpAdapter(
  spec: NativeSpec,
  spawnAgent: SpawnAgent = realSpawnAgent,
): NativeAdapter {
  return {
    spec,
    start(input: TurnInput, sink: TurnSink) {
      const def = acpAgents(input.env)[spec.agent];
      let proc: AgentProc | null = null;
      let rpc: RpcClient | null = null;
      let sessionId: string | null = input.session;
      const done = (async (): Promise<TurnResult> => {
        if (!def) throw new Error(`unknown ACP agent ${spec.agent}`);
        const ro = Array.isArray(input.policy.writePaths) && input.policy.writePaths.length === 0;
        const sandboxEnv =
          def.sandbox && input.policy.sandbox !== "off"
            ? { [def.sandbox.env]: ro ? def.sandbox.readOnly : def.sandbox.write }
            : {};
        proc = spawnAgent(def.command, { cwd: input.cwd, env: { ...input.env, ...sandboxEnv } });
        const p = proc;
        sink.event("native-proc", procEvent(p.pid));
        const c = new RpcClient(p, true);
        rpc = c;
        let reply = "";
        let replaying = false; // session/load streams the old history first
        let usageSeen = false;
        const tools = new Set<string>();
        c.onNotification = (method, params) => {
          if (method !== "session/update" || replaying) return;
          const pr = (params ?? {}) as { sessionId?: string; update?: Record<string, unknown> };
          if (sessionId && pr.sessionId && pr.sessionId !== sessionId) return;
          const u = pr.update ?? {};
          const kind = u.sessionUpdate;
          if (kind === "agent_message_chunk") {
            const content = (u.content ?? {}) as { type?: string; text?: string };
            if (content.type === "text" && typeof content.text === "string") {
              reply += content.text;
              sink.text(content.text);
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const id = String(u.toolCallId ?? "");
            if (!id) return;
            if (
              !tools.has(id) &&
              (kind === "tool_call" || u.status === "in_progress" || u.status === "pending")
            ) {
              tools.add(id);
              sink.toolStart(id, String(u.kind ?? u.title ?? "tool").slice(0, 64), u.rawInput ?? { title: u.title });
            }
            if ((u.status === "completed" || u.status === "failed") && tools.delete(id))
              sink.toolEnd(id, u.status === "failed");
          } else if (kind === "usage_update") {
            const usage = acpUsage((u.usage ?? u) as Record<string, unknown>);
            if (usage) {
              usageSeen = true;
              sink.modelCall({ ...usage, ...(spec.model ? { model: spec.model } : {}) });
            }
          }
        };
        const refusals: string[] = [];
        c.onRequest = (method, params) => {
          if (method !== "session/request_permission") return undefined;
          const pr = (params ?? {}) as { toolCall?: ToolCallRef; options?: PermissionOption[] };
          const tool = pr.toolCall ?? {};
          const why = acpRefusal(tool, input);
          const asked = why === null ? acpApprovalAsk(tool, input) : null;
          if (asked && input.approvals) {
            return input.approvals.request(asked).then((decision) => {
              const allow = decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";
              const always = decision !== "accept" && allow;
              const options = pr.options ?? [];
              const chosen = always
                ? (options.find((o) => o.kind === "allow_always")?.optionId ?? pickOption(options, true))
                : pickOption(options, allow);
              if (!allow) refusals.push("the user declined");
              return chosen
                ? { outcome: { outcome: "selected", optionId: chosen } }
                : { outcome: { outcome: "cancelled" } };
            });
          }
          const option = pickOption(pr.options ?? [], why === null);
          if (why !== null) refusals.push(why);
          if (why !== null)
            sink.event("permission-denied", {
              tool: String(tool.kind ?? "?"),
              title: String(tool.title ?? "").slice(0, 120),
              why,
            });
          if (!option) return { outcome: { outcome: "cancelled" } };
          return { outcome: { outcome: "selected", optionId: option } };
        };
        const init = (await c.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "openseek", version: "0.0.11" },
          },
          INIT_TIMEOUT_MS,
        )) as {
          agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { resume?: unknown } };
        };
        const caps = init.agentCapabilities ?? {};
        const open = { cwd: input.cwd, mcpServers: acpMcpServers(input.mcpServers ?? []) };
        type Modes = { currentModeId?: string; availableModes?: { id?: string }[] };
        let modes: Modes | undefined;
        if (sessionId) {
          if (caps.sessionCapabilities?.resume !== undefined)
            modes = (
              (await c.request("session/resume", { sessionId, ...open }, INIT_TIMEOUT_MS)) as {
                modes?: Modes;
              } | null
            )?.modes;
          else if (caps.loadSession) {
            replaying = true;
            try {
              modes = (
                (await c.request("session/load", { sessionId, ...open }, INIT_TIMEOUT_MS)) as {
                  modes?: Modes;
                } | null
              )?.modes;
            } finally {
              replaying = false;
            }
          } else
            throw new Error(
              `${spec.agent} cannot resume a session (no resume/loadSession capability)`,
            );
        } else {
          const r = (await c.request("session/new", open, INIT_TIMEOUT_MS)) as {
            sessionId?: string;
            modes?: Modes;
          };
          if (!r.sessionId) throw new Error(`${spec.agent} returned no session id`);
          sessionId = r.sessionId;
          modes = r.modes;
        }
        // A mode that auto-approves would skip our permission answers: ask for the agent's asking mode, on new
        // AND resumed sessions; an agent that offers modes but no asking one is refused.
        if (modes?.currentModeId && modes.currentModeId !== "default") {
          if (!modes.availableModes?.some((m) => m.id === "default"))
            throw new Error(
              `${spec.agent} is in mode '${modes.currentModeId}' and offers no "default" (asking) mode`,
            );
          await c.request("session/set_mode", { sessionId, modeId: "default" }, INIT_TIMEOUT_MS);
        }
        if (spec.model) {
          try {
            await c.request(
              "session/set_model",
              { sessionId, modelId: spec.model },
              INIT_TIMEOUT_MS,
            );
          } catch (e) {
            throw new Error(
              `${spec.agent} did not accept the model '${spec.model}': ${(e as Error).message}`,
            );
          }
        }
        const prompt = c.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: input.text }],
        });
        // Recorded once the prompt is on its way: a session that never got the task must not be resumed with only
        // a follow-up (the task and its fleet-result directive would be lost).
        sink.session(sessionId);
        const r = (await prompt) as {
          stopReason?: string;
          usage?: Record<string, unknown>;
          _meta?: { usage?: Record<string, unknown>; modelId?: unknown } & Record<string, unknown>;
        };
        for (const id of tools) sink.toolEnd(id, true);
        // Standard PromptResponse.usage, else the agent's own turn total in _meta (grok: _meta.usage).
        const meta = r._meta ?? {};
        const actual = typeof meta.modelId === "string" ? meta.modelId : (spec.model ?? undefined);
        const usage = acpUsage(r.usage) ?? acpUsage(meta.usage) ?? acpUsage(meta);
        if (usage && !usageSeen) sink.modelCall({ ...usage, ...(actual ? { model: actual } : {}) });
        const survivors = !(await p.kill());
        // Tell an outside reaper this tree is settled, so it never acts on the (possibly recycled) pid later.
        if (!survivors) sink.event("native-proc-done", { pid: p.pid });
        const stop = r.stopReason ?? "end_turn";
        const m = { ...(actual ? { model: actual } : {}), ...(survivors ? { survivors } : {}) };
        if (stop === "end_turn") return { status: "completed", reply, ...m };
        // Some agents (grok) end the whole turn when a permission is refused: that needs a person, not a retry.
        if (stop === "cancelled" && refusals.length)
          return {
            status: "needs-input",
            reply,
            error: `${spec.agent} stopped after OpenSeek refused: ${refusals.slice(0, 3).join("; ")}`,
            ...m,
          };
        return { status: "failed", reply, error: `stopReason ${stop}`, ...m };
      })();
      return {
        // On a failure the runner calls stop(), which kills the tree and reports whether it worked.
        done,
        stop: async () => {
          if (rpc && sessionId) (rpc as RpcClient).notify("session/cancel", { sessionId });
          await Bun.sleep(300);
          if (!proc) return true;
          const ok = await (proc as AgentProc).kill();
          if (ok) sink.event("native-proc-done", { pid: (proc as AgentProc).pid });
          return ok;
        },
      };
    },
  };
}

/** The GUI's MCP servers in ACP's session/new shape (variables as name/value lists). */
export function acpMcpServers(servers: readonly NativeMcpServer[]): unknown[] {
  const pairs = (record: Record<string, string>) => Object.entries(record).map(([name, value]) => ({ name, value }));
  return servers.map((server) =>
    server.transport.type === "stdio"
      ? { name: server.name, command: server.transport.command, args: server.transport.args, env: pairs(server.transport.env) }
      : { type: "http", name: server.name, url: server.transport.url, headers: pairs(server.transport.headers) },
  );
}
