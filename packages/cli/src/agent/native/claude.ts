// Claude Code adapter: one `claude -p --output-format stream-json` process per turn, in the run's cwd.
// The first turn pins a fresh session id (--session-id) so even a cancelled turn can be resumed (--resume).
//
// Permissions (never bypassPermissions): acceptEdits, and nothing prompts — any tool call that would ask is denied
// automatically and shows up in the result's permission_denials. Bash runs inside Claude Code's own sandbox (writes
// confined to the working directory) unless the run's policy says sandbox "off". Read-only stages also lose the
// file-editing tools. Usage per API call comes from the assistant messages; the CLI's own result closes the turn.

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunPolicy } from "../store.ts";
import { type AgentProc, procEvent, realSpawnAgent, type SpawnAgent } from "./proc.ts";
import type {
  NativeMcpServer,
  NativeAdapter,
  NativeApprovalRequest,
  NativeApprovals,
  NativeSpec,
  NativeUsage,
  TurnInput,
  TurnResult,
  TurnSink,
} from "./types.ts";

const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"];
const HOOK_TIMEOUT_S = 60;

/** Tools a person approves in the GUI: Bash only, or every tool that changes something. */
// "all" also asks before MCP tool calls (mcp__<server>__<tool>), which can act outside the workspace.
export const ASK_TOOLS = { commands: "Bash", all: "Bash|Edit|MultiEdit|Write|NotebookEdit|WebFetch|mcp__.*" } as const;
const APPROVAL_HOOK_TIMEOUT_S = 31 * 60;

export interface ApprovalHook {
  url: string;
  token: string;
  ask: keyof typeof ASK_TOOLS;
}

/**
 * The hook that asks the person: it posts the tool call to the turn's approval endpoint and prints the answer
 * (a PreToolUse permission decision). Fail-closed: no answer means the call is refused.
 */
export function approvalHookCommand(hook: Pick<ApprovalHook, "url" | "token">): string {
  const script =
    'out=$(curl -sS --fail --max-time 1900 -H "x-openseek-token: $1" --data-binary @- "$0") || ' +
    '{ echo "openseek: nobody could answer this approval; refusing" >&2; exit 2; }; printf "%s" "$out"';
  return ["sh", "-c", script, hook.url, hook.token].map(shq).join(" ");
}

export function claudeArgs(
  spec: NativeSpec,
  input: Pick<TurnInput, "session" | "policy" | "self">,
  newSession: string | null,
  approvalHook?: ApprovalHook,
  mcp?: { configPath: string; servers: readonly string[] },
): string[] {
  const p: RunPolicy = input.policy;
  const readOnly = Array.isArray(p.writePaths) && p.writePaths.length === 0;
  const args = [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
  ];
  if (spec.model) args.push("--model", spec.model);
  if (input.session) args.push("--resume", input.session);
  else if (newSession) args.push("--session-id", newSession);
  const settings: Record<string, unknown> = {};
  if (p.sandbox === "off") args.push("--allowedTools", "Bash");
  // Fail instead of silently running Bash unconfined when the sandbox backend is missing.
  else
    settings.sandbox = {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    };
  // OpenSeek's own command policy (built-in rules, no-delete, denyCommands) on every Bash call, via a hook that
  // calls back into `openseek agent __cmdcheck` (exit 2 = blocked, the reason goes back to the agent).
  const preToolUse: Record<string, unknown>[] = [];
  if (input.self) {
    preToolUse.push({
      matcher: "Bash",
      hooks: [{ type: "command", command: hookCommand(input.self), timeout: HOOK_TIMEOUT_S }],
    });
  }
  if (approvalHook) {
    preToolUse.push({
      matcher: ASK_TOOLS[approvalHook.ask],
      hooks: [{ type: "command", command: approvalHookCommand(approvalHook), timeout: APPROVAL_HOOK_TIMEOUT_S }],
    });
  }
  if (preToolUse.length) {
    // A user/project `disableAllHooks` must not switch the policy off; the adapter also checks the hook really ran.
    settings.disableAllHooks = false;
    settings.hooks = { PreToolUse: preToolUse };
  }
  if (Object.keys(settings).length) args.push("--settings", JSON.stringify(settings));
  if (readOnly) args.push("--disallowedTools", ...EDIT_TOOLS);
  if (mcp) {
    args.push("--mcp-config", mcp.configPath);
    // Servers the person configured in the GUI: their tools run without the CLI's own prompt (which
    // `--permission-prompts none` would turn into a refusal); supervised modes still ask via the hook.
    if (mcp.servers.length > 0) args.push("--allowedTools", ...mcp.servers.map((name) => `mcp__${name}`));
  }
  return args;
}

/** Claude's --mcp-config document for the GUI's MCP servers. */
export function claudeMcpConfig(servers: readonly NativeMcpServer[]): { mcpServers: Record<string, unknown> } {
  return {
    mcpServers: Object.fromEntries(
      servers.map((server) => [
        server.name,
        server.transport.type === "stdio"
          ? { type: "stdio", command: server.transport.command, args: server.transport.args, env: server.transport.env }
          : { type: "http", url: server.transport.url, headers: server.transport.headers },
      ]),
    ),
  };
}

/**
 * Writes the MCP config to a file only the user can read (it can carry tokens, which must not sit in argv
 * where `ps` shows them); `remove` deletes it once the turn ends.
 */
function writeMcpConfig(servers: readonly NativeMcpServer[]): { path: string; remove(): void } | null {
  if (servers.length === 0) return null;
  const dir = mkdtempSync(join(tmpdir(), "openseek-mcp-"));
  const path = join(dir, "mcp.json");
  writeFileSync(path, JSON.stringify(claudeMcpConfig(servers)), { mode: 0o600 });
  return {
    path,
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** POSIX single-quote for a hook command line. */
export function shq(a: string): string {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

/**
 * The Bash hook command line. Fail-closed: Claude Code treats any exit other than 2 as a non-blocking hook error and
 * would run the command anyway, so a check that crashes (or cannot start) is turned into a refusal here.
 */
export function hookCommand(self: { argv: string[]; cwd: string }): string {
  const script =
    'cd "$0" || { echo "openseek command policy: cannot enter $0; refusing" >&2; exit 2; }; "$@"; rc=$?; ' +
    '[ "$rc" -eq 0 ] && exit 0; [ "$rc" -eq 2 ] || echo "openseek command policy check failed (exit $rc); refusing" >&2; exit 2';
  return ["sh", "-c", script, self.cwd, ...self.argv, "agent", "__cmdcheck"].map(shq).join(" ");
}

/** The command policy a hook enforces, passed to it through the agent's environment. */
export function cmdPolicyEnv(input: Pick<TurnInput, "cwd" | "policy">): string {
  const p = input.policy;
  return JSON.stringify({
    cwd: input.cwd,
    allowRules: p.allowRules ?? [],
    enableRules: p.enableRules ?? [],
    denyCommands: p.denyCommands ?? [],
  });
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Anthropic usage → NativeUsage (input = prompt tokens with cache reads and writes included). */
export function claudeUsage(u: Record<string, unknown> | undefined): NativeUsage {
  const input = num(u?.input_tokens);
  const cr = num(u?.cache_read_input_tokens);
  const cw = num(u?.cache_creation_input_tokens);
  return {
    input: input === null ? null : input + (cr ?? 0) + (cw ?? 0),
    output: num(u?.output_tokens),
    reasoning: null,
    cacheRead: cr,
    cacheWrite: cw,
  };
}

/** Env for the child: the user's own, minus markers that make a nested Claude Code think it is inside another. */
function childEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const { CLAUDECODE: _a, CLAUDE_CODE_ENTRYPOINT: _b, CLAUDE_CODE_SSE_PORT: _c, ...rest } = env;
  return rest;
}

export function claudeAdapter(
  spec: NativeSpec,
  spawnAgent: SpawnAgent = realSpawnAgent,
): NativeAdapter {
  return {
    spec,
    start(input: TurnInput, sink: TurnSink) {
      // The id is pinned with --session-id but only recorded once the CLI reports it (system/init): a start that
      // fails before that leaves no session, so the next turn starts over with the full prompt.
      const newSession = input.session ? null : randomUUID();
      // The hook appends "<tool_use_id> allow|deny" per check. A main-agent Bash call that RAN (non-error result) and
      // has no line ran unchecked. Subagent calls are checked by the hook too but are not visible here.
      const cmdLog = input.self ? join(tmpdir(), `openseek-cmdlog-${randomUUID()}`) : null;
      const bashIds = new Set<string>();
      const bashRan = new Set<string>();
      let proc: AgentProc | null = null;
      const approvalServer = input.approvals ? startApprovalServer(input.approvals) : null;
      const mcpConfig = writeMcpConfig(input.mcpServers ?? []);
      const done = (async (): Promise<TurnResult> => {
        proc = spawnAgent(claudeArgs(
          spec,
          input,
          newSession,
          approvalServer?.hook,
          mcpConfig ? { configPath: mcpConfig.path, servers: (input.mcpServers ?? []).map((server) => server.name) } : undefined,
        ), {
          cwd: input.cwd,
          env: {
            ...childEnv(input.env),
            OPENSEEK_CMD_POLICY: cmdPolicyEnv(input),
            ...(cmdLog ? { OPENSEEK_CMD_LOG: cmdLog } : {}),
          },
        });
        const p = proc;
        sink.event("native-proc", procEvent(p.pid));
        let result: Record<string, unknown> | null = null;
        let model: string | undefined;
        // Per API call, from the raw stream (--include-partial-messages): message_start carries the prompt usage,
        // message_delta the final output usage; the first content delta is the call's first token. Without stream
        // events (older CLIs) the assistant messages' usage is used instead (output tokens may then be partial).
        let cur: {
          id: string;
          first: number | null;
          last: number;
          usage: Record<string, unknown>;
        } | null = null;
        let streamed = false;
        let callStart = Date.now();
        const tools = new Set<string>();
        const closeCall = () => {
          if (!cur) return;
          sink.modelCall({
            ...claudeUsage(cur.usage),
            ...(model ? { model } : {}),
            startedAt: callStart,
            firstOutputAt: cur.first,
            endedAt: cur.last,
          });
          callStart = cur.last;
          cur = null;
        };
        const openCall = (id: string, usage: Record<string, unknown> | undefined) => {
          closeCall();
          cur = { id, first: null, last: Date.now(), usage: { ...(usage ?? {}) } };
        };
        p.onLine((line) => {
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          if (ev.type === "system" && ev.subtype === "init") {
            if (typeof ev.session_id === "string") sink.session(ev.session_id);
            if (typeof ev.model === "string") model = ev.model;
            return;
          }
          if (ev.type === "stream_event") {
            if (ev.parent_tool_use_id) return; // a subagent's call: its parent's tool span covers it
            streamed = true;
            const se = (ev.event ?? {}) as {
              type?: string;
              message?: { id?: string; usage?: Record<string, unknown> };
              usage?: Record<string, unknown>;
            };
            if (se.type === "message_start") openCall(se.message?.id ?? "", se.message?.usage);
            else if (
              cur &&
              (se.type === "content_block_delta" || se.type === "content_block_start")
            ) {
              cur.first ??= Date.now();
              cur.last = Date.now();
            } else if (cur && se.type === "message_delta") {
              cur.usage = { ...cur.usage, ...(se.usage ?? {}) };
              cur.last = Date.now();
            } else if (se.type === "message_stop") closeCall();
            return;
          }
          if (ev.type === "assistant") {
            if (ev.parent_tool_use_id) return; // a subagent's message: its parent's tool span covers it
            const msg = (ev.message ?? {}) as {
              id?: string;
              content?: Record<string, unknown>[];
              usage?: Record<string, unknown>;
            };
            if (!streamed) {
              const id = msg.id ?? "";
              if (!cur || cur.id !== id) {
                openCall(id, msg.usage);
                if (cur) (cur as { first: number | null }).first = Date.now();
              }
              if (cur) {
                (cur as { last: number }).last = Date.now();
                if (msg.usage) (cur as { usage: Record<string, unknown> }).usage = msg.usage;
              }
            }
            for (const c of msg.content ?? []) {
              if (c.type === "text" && typeof c.text === "string") sink.text(c.text);
              if (c.type === "tool_use" && typeof c.id === "string") {
                if (c.name === "Bash") bashIds.add(c.id);
                tools.add(c.id);
                sink.toolStart(c.id, String(c.name ?? "tool"), c.input);
              }
            }
            return;
          }
          if (ev.type === "user") {
            const msg = (ev.message ?? {}) as { content?: Record<string, unknown>[] };
            for (const c of Array.isArray(msg.content) ? msg.content : []) {
              if (
                c.type === "tool_result" &&
                typeof c.tool_use_id === "string" &&
                tools.delete(c.tool_use_id)
              ) {
                // Every Bash call that reached a result counts (one that ran and exited non-zero is an error result
                // too); only Claude Code's own input-validation errors never reach the hook.
                if (
                  bashIds.has(c.tool_use_id as string) &&
                  !(
                    c.is_error === true &&
                    /^\s*<tool_use_error>\s*InputValidationError/.test(resultText(c.content))
                  )
                )
                  bashRan.add(c.tool_use_id as string);
                if (!streamed) closeCall();
                callStart = Date.now();
                sink.toolEnd(c.tool_use_id, c.is_error === true, resultText(c.content));
              }
            }
            return;
          }
          if (ev.type === "result") {
            p.track?.(); // last sign of life: remember everything it started before it exits
            closeCall();
            result = ev;
          }
        });
        p.write(input.text);
        p.endInput();
        const code = await p.exited;
        // Background shells the agent left (dev servers, watchers) must not outlive the turn.
        const survivors = !(await p.kill());
        // Tell an outside reaper this tree is settled, so it never acts on the (possibly recycled) pid later.
        if (!survivors) sink.event("native-proc-done", { pid: p.pid });
        closeCall();
        for (const id of tools) sink.toolEnd(id, true);
        const logged = cmdLog ? loggedIds(cmdLog) : null;
        if (cmdLog) rmSync(cmdLog, { force: true });
        const unchecked = logged ? [...bashRan].filter((id) => !logged.has(id)) : [];
        if (unchecked.length) {
          sink.event("native-policy-unchecked", { ran: bashRan.size, unchecked: unchecked.length });
          return {
            status: "needs-input",
            reply: "",
            error: `${unchecked.length} of ${bashRan.size} Bash calls ran without OpenSeek's command-policy check (hooks disabled or timed out?); review the cwd before retrying`,
            ...(survivors ? { survivors } : {}),
          };
        }
        const r = result as Record<string, unknown> | null;
        // 127 = the CLI could not be started at all: a provider problem, not a task failure.
        if (!r && code === 127)
          throw new Error(`claude not runnable (exit 127)${tailOf(p.stderrTail())}`);
        if (!r)
          return {
            status: "failed",
            reply: "",
            error: `claude exited ${code} without a result${tailOf(p.stderrTail())}`,
            ...(survivors ? { survivors } : {}),
            ...(model ? { model } : {}),
          };
        const denials = Array.isArray(r.permission_denials)
          ? (r.permission_denials as { tool_name?: string }[])
          : [];
        if (denials.length)
          sink.event("permission-denied", {
            tools: [...new Set(denials.map((d) => d.tool_name ?? "?"))].slice(0, 20),
            count: denials.length,
          });
        const reply = typeof r.result === "string" ? r.result : "";
        if (r.is_error === true || r.subtype !== "success")
          return {
            status: "failed",
            reply,
            error: `${String(r.subtype ?? "error")}: ${reply || tailOf(p.stderrTail())}`.slice(
              0,
              500,
            ),
            ...(survivors ? { survivors } : {}),
            ...(model ? { model } : {}),
          };
        return {
          status: "completed",
          reply,
          ...(survivors ? { survivors } : {}),
          ...(model ? { model } : {}),
        };
      })().finally(() => {
        approvalServer?.stop();
        mcpConfig?.remove();
      });
      return {
        done,
        stop: async () => {
          approvalServer?.stop();
          if (!proc) return true;
          const ok = await (proc as AgentProc).kill();
          if (ok) sink.event("native-proc-done", { pid: (proc as AgentProc).pid });
          return ok;
        },
      };
    },
  };
}

/** What the hook shows the person for one tool call. */
export function approvalAsk(toolName: string, toolInput: Record<string, unknown>): NativeApprovalRequest {
  if (toolName === "Bash") {
    return {
      kind: "command",
      prompt: String(toolInput.command ?? ""),
      ...(typeof toolInput.description === "string" ? { reason: toolInput.description } : {}),
    };
  }
  const file = toolInput.file_path ?? toolInput.notebook_path;
  if (typeof file === "string") return { kind: "file-change", prompt: file };
  if (toolName === "WebFetch") return { kind: "permission", prompt: `Fetch ${String(toolInput.url ?? "")}` };
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) return { kind: "permission", prompt: `Use ${mcp[2]} from the ${mcp[1]} MCP server` };
  return { kind: "permission", prompt: toolName };
}

/**
 * The turn's approval endpoint on 127.0.0.1 (a random port and token): each hook call asks the person and answers
 * with a PreToolUse permission decision. "For this session" answers let the same call through again unasked.
 */
export function startApprovalServer(approvals: NativeApprovals): { hook: ApprovalHook; stop(): void } {
  const token = randomUUID();
  const allowed = new Set<string>();
  const decide = (allow: boolean, reason: string) =>
    Response.json({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: allow ? "allow" : "deny",
        permissionDecisionReason: reason,
      },
    });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.headers.get("x-openseek-token") !== token) return new Response("forbidden", { status: 403 });
      const body = (await request.json().catch(() => ({}))) as {
        tool_name?: string;
        tool_input?: Record<string, unknown>;
      };
      const ask = approvalAsk(String(body.tool_name ?? "tool"), body.tool_input ?? {});
      const key = `${ask.kind}:${ask.prompt}`;
      if (allowed.has(key)) return decide(true, "Approved earlier in this session.");
      const decision = await approvals.request(ask);
      if (decision === "acceptForSession" || decision === "acceptAlways") allowed.add(key);
      if (decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways") {
        return decide(true, "The user approved this.");
      }
      return decide(false, decision === "cancel" ? "The user stopped the run." : "The user declined this.");
    },
  });
  return {
    hook: { url: `http://127.0.0.1:${server.port}/`, token, ask: approvals.ask },
    stop: () => void server.stop(true),
  };
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 2000);
  if (Array.isArray(content))
    return content
      .map((x) =>
        typeof (x as { text?: unknown })?.text === "string" ? (x as { text: string }).text : "",
      )
      .join(" ")
      .slice(0, 2000);
  return "";
}

function loggedIds(path: string): Set<string> {
  try {
    return new Set(
      readFileSync(path, "utf8")
        .split("\n")
        .map((l) => l.split(" ")[0] ?? "")
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

function tailOf(s: string): string {
  const t = s.trim();
  return t ? `: ${t.slice(-300)}` : "";
}
