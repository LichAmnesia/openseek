// The thread's permission mode, applied to OpenSeek's own tools. The session asks before every
// tool that is not marked `auto` (writes, commands, …); this decides which of those reach the user.
import type { ApprovalAsk, ApprovalDecision } from "./dispatcher.ts";

const FILE_TOOLS = new Set(["write", "edit", "apply_patch", "notebook_edit"]);
const COMMAND_TOOLS = new Set(["bash", "powershell", "repl"]);

interface ToolCall {
  readonly name: string;
  readonly input: unknown;
}

const field = (input: unknown, key: string): string | undefined => {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};

export function approvalAsk(call: ToolCall): ApprovalAsk {
  if (COMMAND_TOOLS.has(call.name)) {
    return { kind: "command", prompt: field(call.input, "command") ?? field(call.input, "code") ?? call.name };
  }
  if (FILE_TOOLS.has(call.name)) {
    return { kind: "file-change", prompt: field(call.input, "path") ?? call.name, reason: call.name };
  }
  return { kind: "permission", prompt: call.name };
}

/**
 * The session's approval hook for one run, or undefined when the mode never asks.
 * "Accept for session" covers later calls of the same kind in this run.
 */
export function openseekApprovalHook(
  runtimeMode: string | undefined,
  requestApproval: ((ask: ApprovalAsk) => Promise<ApprovalDecision>) | undefined,
): ((call: ToolCall) => Promise<boolean>) | undefined {
  if (!requestApproval) return undefined;
  if (runtimeMode !== "approval-required" && runtimeMode !== "auto-accept-edits") return undefined;
  const accepted = new Set<ApprovalAsk["kind"]>();
  return async (call) => {
    const ask = approvalAsk(call);
    if (runtimeMode === "auto-accept-edits" && ask.kind === "file-change") return true;
    if (accepted.has(ask.kind)) return true;
    const decision = await requestApproval(ask);
    if (decision === "acceptForSession" || decision === "acceptAlways") accepted.add(ask.kind);
    return decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";
  };
}
