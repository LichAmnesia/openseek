// Contract between the native runner (lifecycle, fleet-result, osp) and one agent CLI adapter (claude, codex, acp).
// An adapter runs ONE turn: it starts or resumes the agent's own session, streams what happens to the sink, and
// resolves with the turn's final reply. It owns the agent process and must be able to stop it.

import type { RunPolicy } from "../store.ts";

export const NATIVE_PROVIDERS = ["claude", "codex", "acp"] as const;
export type NativeProvider = (typeof NATIVE_PROVIDERS)[number];

/** Native providers, plus the retired "t3" (its runs map onto them: see parseNativeModel). */
export function isNativeProvider(p: string | null | undefined): p is NativeProvider | "t3" {
  return p === "t3" || (NATIVE_PROVIDERS as readonly string[]).includes(p ?? "");
}

export interface NativeUsage {
  /** Prompt tokens, cached included. Null = not reported (never 0 for unknown). */
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface TurnSink {
  /** Assistant text as it arrives (the first call marks the first output of the current model call). */
  text(chunk: string): void;
  /** `input`: the call's arguments as the agent reports them (for display; sinks may ignore it). */
  toolStart(id: string, name: string, input?: unknown): void;
  /** `output`: the call's result text, when the agent reports one (for display; sinks may ignore it). */
  toolEnd(id: string, failed: boolean, output?: string): void;
  /** Live output of a running command, as the agent streams it (display only). */
  toolOutput?(id: string, chunk: string): void;
  /** One model request finished. Times default to what the sink observed. */
  modelCall(
    u: NativeUsage & {
      model?: string;
      startedAt?: number;
      firstOutputAt?: number | null;
      endedAt?: number;
    },
  ): void;
  /** Store a run event (ids, names, counters: never credentials). */
  event(kind: string, data: Record<string, unknown>): void;
  /** The agent's session id, as soon as it is known (so a cancelled turn can still be resumed). */
  session(id: string): void;
}

export interface TurnInput {
  text: string;
  /** Agent session to resume; null starts a new one. */
  session: string | null;
  cwd: string;
  policy: RunPolicy;
  env: Record<string, string | undefined>;
  /** How to run this openseek (argv + the dir to run it from), for agent hooks that call back into it. */
  self?: { argv: string[]; cwd: string };
  /**
   * A person answers the agent's permission requests (the GUI). Absent: nothing ever waits — the
   * policy answers, as for Fleet runs. `ask` picks what needs a yes: "commands", or "all" (edits too).
   */
  approvals?: NativeApprovals;
  /** MCP servers to give the agent for this turn, beside the ones its own config names (the GUI's settings). */
  mcpServers?: NativeMcpServer[];
}

/** One MCP server, secrets filled in. Variables are name → value. */
export interface NativeMcpServer {
  name: string;
  transport:
    | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
    | { type: "http"; url: string; headers: Record<string, string> };
}

export interface NativeApprovalRequest {
  kind: "command" | "file-change" | "permission";
  /** The command line, or the file to change. */
  prompt: string;
  reason?: string;
}

export type NativeApprovalDecision = "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";

export interface NativeApprovals {
  ask: "commands" | "all";
  request(req: NativeApprovalRequest): Promise<NativeApprovalDecision>;
}

export type TurnStatus = "completed" | "failed" | "needs-input";

export interface TurnResult {
  status: TurnStatus;
  /** The turn's final assistant text (where the fleet-result block is). */
  reply: string;
  error?: string;
  /** True when the agent's process tree could not be stopped after the turn (it may still write in the cwd). */
  survivors?: boolean;
  /** Model the agent actually used, when it says. */
  model?: string;
}

export interface NativeTurn {
  done: Promise<TurnResult>;
  /** Interrupt the agent and kill its process tree. Resolves true once nothing of it runs any more. */
  stop(): Promise<boolean>;
}

export interface NativeSpec {
  provider: NativeProvider;
  /** claude | codex | the ACP agent name (grok, agy, …) */
  agent: string;
  /** null = the agent's own default */
  model: string | null;
}

export interface NativeAdapter {
  spec: NativeSpec;
  start(input: TurnInput, sink: TurnSink): NativeTurn;
}
