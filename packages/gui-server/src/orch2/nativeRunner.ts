// Codex and Claude threads: each turn runs the agent's own CLI through openseek's native adapters
// (packages/cli/src/agent/native — `claude -p` stream-json, `codex app-server`), on the user's own
// sign-in. OpenSeek never reads the CLIs' tokens. The agent keeps its own session; the thread
// remembers its id (the runner's `wire`) so the next turn resumes it.
//
// Permissions follow the thread's runtime mode, as upstream maps them: Full access turns the
// agents' sandboxes off; Auto keeps them (writes stay in the thread's folder) and nothing asks;
// Auto-accept edits asks the user before commands and Supervised before edits too, through the
// upstream approval cards (runtime requests).
import { realAdapter } from "../../../cli/src/agent/native/index.ts";
import type {
  NativeAdapter,
  NativeApprovals,
  NativeMcpServer,
  NativeSpec,
  TurnInput,
  TurnSink,
} from "../../../cli/src/agent/native/types.ts";

import type { TurnRunner, TurnRunRequest, TurnRunOutcome } from "./dispatcher.ts";
import { withAttachmentPaths } from "./openseek.ts";

/** Provider instances this runner serves, by the upstream driver kinds: the CLI each one drives. */
export const NATIVE_INSTANCES: Readonly<Record<string, Pick<NativeSpec, "provider" | "agent">>> = {
  codex: { provider: "codex", agent: "codex" },
  claudeAgent: { provider: "claude", agent: "claude" },
  // Antigravity's CLI over the Agent Client Protocol.
  antigravity: { provider: "acp", agent: "agy" },
  // Grok Build's CLI over ACP (`grok agent stdio`); upstream ships this driver switched off.
  grok: { provider: "acp", agent: "grok" },
};

interface NativeWire {
  readonly native: { readonly provider: string; readonly session: string };
}

/**
 * The agents' tool calls under the names and argument shapes the GUI's turn items know
 * (toolItems.ts): commands, file edits and web searches get their own rows.
 */
export function displayTool(name: string, input: unknown): { name: string; input: unknown } {
  const args = (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>;
  switch (name) {
    case "Bash":
      return { name: "bash", input: { command: args.command } };
    case "Write":
      return { name: "write", input: { file_path: args.file_path } };
    case "Edit":
    case "MultiEdit":
      return { name: "edit", input: args };
    case "WebSearch":
    case "webSearch":
      return { name: "web_search", input: { query: args.query } };
    // ACP tool kinds (Antigravity).
    case "execute":
      return { name: "bash", input: { command: args.command ?? args.cmd ?? args.commandLine ?? args.title } };
    case "edit":
      return { name: "edit", input: { file_path: args.file_path ?? args.path ?? args.filePath } };
    case "commandExecution": {
      const command = Array.isArray(args.command) ? args.command.join(" ") : args.command;
      return { name: "bash", input: { command } };
    }
    case "fileChange": {
      const changes = Array.isArray(args.changes) ? (args.changes as Record<string, unknown>[]) : [];
      const path = changes.map((change) => change.path).find((p) => typeof p === "string");
      return path ? { name: "apply_patch", input: { path } } : { name: "apply_patch", input: {} };
    }
    default:
      return { name, input: input ?? {} };
  }
}

/** The adapter's policy and who answers its permission requests, for a thread's runtime mode. */
export function permissionsFor(
  runtimeMode: string | undefined,
  requestApproval: TurnRunRequest["requestApproval"],
): Pick<TurnInput, "policy" | "approvals"> {
  const ask: NativeApprovals["ask"] | null =
    runtimeMode === "approval-required" ? "all" : runtimeMode === "auto-accept-edits" ? "commands" : null;
  if (ask && requestApproval) return { policy: {}, approvals: { ask, request: requestApproval } };
  if (runtimeMode === "auto" || ask) return { policy: {} };
  return { policy: { sandbox: "off" } };
}

const isNativeWire = (wire: unknown): wire is NativeWire =>
  typeof wire === "object" &&
  wire !== null &&
  typeof (wire as NativeWire).native?.session === "string";

/** A thread that moves to an agent mid-conversation hands it the earlier turns as context. */
export function withHistory(request: Pick<TurnRunRequest, "text" | "history">): string {
  if (request.history.length === 0) return request.text;
  const transcript = request.history
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`)
    .join("\n\n");
  return `Earlier in this conversation (with another agent):\n\n${transcript}\n\n---\n\n${request.text}`;
}

/**
 * Instances beyond the built-in CLIs, resolved when a turn starts: ACP Registry agents, and extra
 * Claude/Codex instances (a second account), whose `env` points the CLI at that account's home.
 */
export type ExtraInstances = (
  instanceId: string,
) => (Pick<NativeSpec, "provider" | "agent"> & { readonly env?: Record<string, string> }) | null;

export function nativeSpec(instanceId: string, model: string, extra?: ExtraInstances): NativeSpec | null {
  const cli = NATIVE_INSTANCES[instanceId] ?? extra?.(instanceId) ?? null;
  if (!cli) return null;
  return { provider: cli.provider, agent: cli.agent, model: model === "default" || model === "" ? null : model };
}

export function nativeRunner(
  adapterFor: (spec: NativeSpec) => NativeAdapter = realAdapter,
  env: Record<string, string | undefined> = process.env,
  /** The stored file behind a chat attachment id: the agent gets its path. */
  attachmentPath?: (attachmentId: string) => string | null,
  /** The MCP servers a thread's agent gets from the GUI's settings. */
  mcpServersFor?: (threadId: string) => NativeMcpServer[],
  extra?: ExtraInstances,
): TurnRunner {
  return {
    async run(request: TurnRunRequest): Promise<TurnRunOutcome> {
      const spec = nativeSpec(request.providerInstanceId ?? "", request.model, extra);
      const instanceEnv = NATIVE_INSTANCES[request.providerInstanceId ?? ""]
        ? undefined
        : extra?.(request.providerInstanceId ?? "")?.env;
      if (!spec) return { status: "failed", error: `No agent CLI serves ${request.providerInstanceId}.` };
      const resumable =
        isNativeWire(request.wire) && request.wire.native.provider === spec.provider
          ? request.wire.native.session
          : null;
      const names = new Map<string, string>();
      const sink: TurnSink = {
        text: (chunk) => request.onText(chunk),
        toolStart: (id, name, input) => {
          const shown = displayTool(name, input);
          names.set(id, shown.name);
          request.onToolCall?.({ id, name: shown.name, input: shown.input });
        },
        toolEnd: (id, failed, output) =>
          request.onToolResult?.({
            id,
            name: names.get(id) ?? "tool",
            result: failed
              ? { kind: "error", message: output || "The tool call failed." }
              : { kind: "text", text: output ?? "" },
          }),
        toolOutput: (id, chunk) => request.onToolOutput?.({ id, chunk }),
        modelCall: () => {},
        event: () => {},
        session: (session) => request.onWire?.({ native: { provider: spec.provider, session } }),
      };
      const turn = adapterFor(spec).start(
        {
          text: withAttachmentPaths(
            resumable ? request.text : withHistory(request),
            request.attachments,
            attachmentPath,
          ),
          session: resumable,
          cwd: request.cwd ?? process.cwd(),
          ...permissionsFor(request.runtimeMode, request.requestApproval),
          ...(mcpServersFor ? { mcpServers: mcpServersFor(request.threadId) } : {}),
          env: instanceEnv ? { ...env, ...instanceEnv } : env,
        },
        sink,
      );
      const stop = () => void turn.stop();
      request.signal.addEventListener("abort", stop, { once: true });
      try {
        const result = await turn.done;
        if (request.signal.aborted) return { status: "cancelled" };
        if (result.status === "failed") {
          return { status: "failed", error: result.error ?? `${spec.agent} failed.` };
        }
        return { status: "completed" };
      } catch (error) {
        if (request.signal.aborted) return { status: "cancelled" };
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      } finally {
        request.signal.removeEventListener("abort", stop);
      }
    },
  };
}

/** Sends each turn to the native runner when its thread uses Codex or Claude, else to `fallback`. */
export function routedRunner(fallback: TurnRunner, native: TurnRunner, extra?: ExtraInstances): TurnRunner {
  return {
    run: (request) => {
      const id = request.providerInstanceId ?? "";
      return (NATIVE_INSTANCES[id] || extra?.(id) ? native : fallback).run(request);
    },
  };
}
