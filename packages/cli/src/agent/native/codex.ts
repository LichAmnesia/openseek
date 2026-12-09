// Codex adapter: one `codex app-server` per worker turn (JSON-RPC over stdio), so stopping a run kills exactly its
// own Codex — unlike T3, whose Codex threads share one app-server that cannot be interrupted from outside.
//
// Permissions: approvalPolicy "never" (nothing ever waits for an answer) with Codex's own OS sandbox doing the
// enforcement — "workspace-write" (writes confined to the cwd), "read-only" for read-only stages, and
// "danger-full-access" only when the run's policy says sandbox "off". Usage comes from thread/tokenUsage/updated,
// one per model request.

import { RpcClient } from "./jsonrpc.ts";
import { type AgentProc, procEvent, realSpawnAgent, type SpawnAgent } from "./proc.ts";
import type {
  NativeMcpServer,
  NativeAdapter,
  NativeSpec,
  NativeUsage,
  TurnInput,
  TurnResult,
  TurnSink,
} from "./types.ts";

const TOOL_ITEMS = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "collabAgentToolCall",
]);
const INIT_TIMEOUT_MS = 60_000;

/** "never" unless a person answers: then Codex asks before untrusted commands ("all") or when it sees fit. */
export function codexApprovalPolicy(input: Pick<TurnInput, "approvals">): "never" | "untrusted" | "on-request" {
  if (!input.approvals) return "never";
  return input.approvals.ask === "all" ? "untrusted" : "on-request";
}

export function codexSandbox(
  input: Pick<TurnInput, "policy">,
): "read-only" | "workspace-write" | "danger-full-access" {
  const p = input.policy;
  if (Array.isArray(p.writePaths) && p.writePaths.length === 0) return "read-only";
  return p.sandbox === "off" ? "danger-full-access" : "workspace-write";
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

export function codexUsage(last: Record<string, unknown> | undefined): NativeUsage {
  return {
    input: num(last?.inputTokens),
    output: num(last?.outputTokens),
    reasoning: num(last?.reasoningOutputTokens),
    cacheRead: num(last?.cachedInputTokens),
    cacheWrite: num(last?.cacheWriteInputTokens),
  };
}

function itemName(item: Record<string, unknown>): string {
  if (item.type === "mcpToolCall")
    return `${String(item.server ?? "mcp")}.${String(item.tool ?? "tool")}`;
  if (item.type === "dynamicToolCall") return String(item.tool ?? item.name ?? "tool");
  return String(item.type);
}

export function codexAdapter(
  spec: NativeSpec,
  spawnAgent: SpawnAgent = realSpawnAgent,
): NativeAdapter {
  return {
    spec,
    start(input: TurnInput, sink: TurnSink) {
      let proc: AgentProc | null = null;
      let rpc: RpcClient | null = null;
      let threadId: string | null = input.session;
      let turnId: string | null = null;
      const done = (async (): Promise<TurnResult> => {
        proc = spawnAgent(["codex", "app-server"], { cwd: input.cwd, env: input.env });
        const p = proc;
        sink.event("native-proc", procEvent(p.pid));
        const c = new RpcClient(p, false);
        rpc = c;
        let model: string | undefined;
        let reply = "";
        let needsInput: string | null = null;
        const tools = new Set<string>();
        const startedItems = new Map<string, Record<string, unknown>>();
        let resolveTurn: (t: { status: string; error?: string }) => void = () => undefined;
        const turnDone = new Promise<{ status: string; error?: string }>((res) => {
          resolveTurn = res;
        });
        void p.exited.then((code) =>
          resolveTurn({
            status: "failed",
            error: `codex app-server exited (code ${code})${tailOf(p.stderrTail())}`,
          }),
        );
        c.onNotification = (method, params) => {
          const pr = (params ?? {}) as Record<string, unknown>;
          if (pr.threadId && threadId && pr.threadId !== threadId) return; // a subagent thread
          if (method === "item/started" || method === "item/completed") {
            const item = (pr.item ?? {}) as Record<string, unknown>;
            const id = String(item.id ?? "");
            if (TOOL_ITEMS.has(String(item.type))) {
              if (method === "item/started") startedItems.set(id, item);
              else startedItems.delete(id);
              if (method === "item/started" && !tools.has(id)) {
                tools.add(id);
                sink.toolStart(id, itemName(item), item);
              } else if (method === "item/completed" && tools.delete(id)) {
                const st = String(item.status ?? "");
                sink.toolEnd(
                  id,
                  st === "failed" ||
                    st === "declined" ||
                    (typeof item.exitCode === "number" && item.exitCode !== 0),
                  typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined,
                );
              }
            }
            if (
              method === "item/completed" &&
              item.type === "agentMessage" &&
              typeof item.text === "string"
            ) {
              // The turn's reply is its last agent message.
              reply = item.text;
              sink.text(item.text);
            }
            return;
          }
          if (method === "item/commandExecution/outputDelta") {
            if (typeof pr.itemId === "string" && typeof pr.delta === "string") {
              sink.toolOutput?.(pr.itemId, pr.delta);
            }
            return;
          }
          if (method === "thread/tokenUsage/updated") {
            const tu = (pr.tokenUsage ?? {}) as { last?: Record<string, unknown> };
            sink.modelCall({ ...codexUsage(tu.last), ...(model ? { model } : {}) });
            return;
          }
          if (method === "turn/completed") {
            const t = (pr.turn ?? {}) as {
              id?: string;
              status?: string;
              error?: { message?: string; additionalDetails?: string } | null;
            };
            if (turnId && t.id && t.id !== turnId) return;
            const err = t.error
              ? [t.error.message, t.error.additionalDetails].filter(Boolean).join(": ")
              : undefined;
            resolveTurn({ status: String(t.status ?? "failed"), ...(err ? { error: err } : {}) });
            return;
          }
          if (method === "error") {
            const e = (pr.error ?? {}) as { message?: string };
            if (pr.willRetry !== true && e.message)
              sink.event("native-error", { message: e.message.slice(0, 300) });
          }
        };
        c.onRequest = (method, params) => {
          const asked = (params ?? {}) as Record<string, unknown>;
          if (
            input.approvals &&
            (method === "item/commandExecution/requestApproval" ||
              method === "item/fileChange/requestApproval")
          ) {
            const command = method === "item/commandExecution/requestApproval";
            const item = startedItems.get(String(asked.itemId ?? "")) ?? {};
            const shown = command
              ? asked.command ?? item.command
              : (Array.isArray(item.changes) ? (item.changes as { path?: unknown }[]) : [])
                  .map((change) => change.path)
                  .filter((path) => typeof path === "string")
                  .join(", ");
            return input.approvals
              .request({
                kind: command ? "command" : "file-change",
                prompt: Array.isArray(shown) ? shown.join(" ") : String(shown || (command ? "a command" : "file changes")),
                ...(typeof asked.reason === "string" ? { reason: asked.reason } : {}),
              })
              .then((decision) => ({
                decision: decision === "acceptAlways" ? "acceptForSession" : decision,
              }));
          }
          // approvalPolicy "never" should mean no approvals; anything that still asks is declined and recorded.
          sink.event("permission-denied", { request: method });
          if (
            method === "item/commandExecution/requestApproval" ||
            method === "item/fileChange/requestApproval"
          )
            return { decision: "decline" };
          if (method === "execCommandApproval" || method === "applyPatchApproval")
            return { decision: "denied" };
          if (
            method === "item/tool/requestUserInput" ||
            method === "mcpServer/elicitation/request"
          ) {
            needsInput = `codex asked for user input (${method})`;
            resolveTurn({ status: "needs-input", error: needsInput });
            return undefined;
          }
          void params;
          return undefined;
        };
        await c.request(
          "initialize",
          { clientInfo: { name: "openseek", version: "0.0.11" }, capabilities: null },
          INIT_TIMEOUT_MS,
        );
        c.notify("initialized");
        const mcp = codexMcpConfig(input.mcpServers ?? []);
        const common = {
          cwd: input.cwd,
          approvalPolicy: codexApprovalPolicy(input),
          sandbox: codexSandbox(input),
          ...(spec.model ? { model: spec.model } : {}),
          ...(Object.keys(mcp).length > 0 ? { config: mcp } : {}),
        };
        const opened = (await c.request(
          threadId ? "thread/resume" : "thread/start",
          threadId ? { threadId, ...common } : common,
          INIT_TIMEOUT_MS,
        )) as {
          thread?: { id?: string };
          model?: string;
        };
        threadId = opened.thread?.id ?? threadId;
        if (!threadId) throw new Error("codex app-server returned no thread id");
        model = opened.model ?? spec.model ?? undefined;
        const started = (await c.request(
          "turn/start",
          { threadId, input: [{ type: "text", text: input.text, text_elements: [] }] },
          INIT_TIMEOUT_MS,
        )) as {
          turn?: { id?: string };
        };
        // Recorded only once the turn carrying the task was accepted (see the ACP adapter for why).
        sink.session(threadId);
        turnId = started.turn?.id ?? null;
        const end = await turnDone;
        for (const id of tools) sink.toolEnd(id, true);
        const survivors = !(await p.kill());
        // Tell an outside reaper this tree is settled, so it never acts on the (possibly recycled) pid later.
        if (!survivors) sink.event("native-proc-done", { pid: p.pid });
        const m = { ...(model ? { model } : {}), ...(survivors ? { survivors } : {}) };
        if (end.status === "completed") return { status: "completed", reply, ...m };
        if (end.status === "needs-input")
          return { status: "needs-input", reply, ...(end.error ? { error: end.error } : {}), ...m };
        return {
          status: "failed",
          reply,
          error: `${end.status}${end.error ? `: ${end.error}` : ""}`,
          ...m,
        };
      })();
      return {
        // On a failure the runner calls stop(), which kills the tree and reports whether it worked.
        done,
        stop: async () => {
          if (rpc && threadId && turnId)
            await (rpc as RpcClient)
              .request("turn/interrupt", { threadId, turnId }, 5000)
              .catch(() => undefined);
          if (!proc) return true;
          const ok = await (proc as AgentProc).kill();
          if (ok) sink.event("native-proc-done", { pid: (proc as AgentProc).pid });
          return ok;
        },
      };
    },
  };
}

function tailOf(s: string): string {
  const t = s.trim();
  return t ? `: ${t.slice(-300)}` : "";
}

/** The GUI's MCP servers as Codex thread config, one `mcp_servers.<name>` key each so the user's own stay. */
export function codexMcpConfig(servers: readonly NativeMcpServer[]): Record<string, unknown> {
  return Object.fromEntries(
    servers.map((server) => [
      `mcp_servers.${server.name}`,
      server.transport.type === "stdio"
        ? { command: server.transport.command, args: server.transport.args, env: server.transport.env }
        : { url: server.transport.url, http_headers: server.transport.headers },
    ]),
  );
}
