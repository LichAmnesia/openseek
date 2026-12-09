// @openseek/session — Streaming run loop, cancel handling, transform shims (G1.3 + G1.6).
// SPEC.md milestones v0.1 G1.3 + G1.6.

export const PACKAGE_NAME = "@openseek/session";

export type {
  ReasoningEffort,
  RunOptions,
  SessionState,
  StreamEvent,
  PolicyDecision,
  ToolApprovalRequest,
  ToolCallReq,
  ToolPolicy,
  ToolPolicyRequest,
  ToolCallResolution,
  UsageSnapshot,
} from "./types.ts";

export { runSession } from "./run.ts";
export { bashPathTargets, createPathPolicy, nearestRoot } from "./policy/path-policy.ts";
export type { PathPolicyOptions } from "./policy/path-policy.ts";
export { outsideWritePaths, writePathRegexSource } from "./policy/write-paths.ts";
export {
  checkCommand,
  COMMAND_RULE_IDS,
  COMMAND_RULES,
  combinePolicies,
  createCommandPolicy,
} from "./policy/command-policy.ts";
export type { CommandPolicyOptions, CommandRule } from "./policy/command-policy.ts";
export { parseShell } from "./policy/shell-parse.ts";
export { shellPathTargets } from "./policy/shell-paths.ts";
export { filterToolsByMode } from "./mode-gate.ts";
export { convertToAiSdk, convertToolsToAiSdk, replayableArgs } from "./transform.ts";
export { withoutFileBodies } from "./tool-output.ts";

export * as compact from "./compact/index.ts";
export {
  CLEARED_TOOL_RESULT_MARKER,
  autoCompact,
  compactNow,
  decideCompact,
  microCompact,
  reactiveCompact,
  sessionMemoryCompact,
  shouldReactiveCompact,
  snipCompact,
  type CompactInput,
  type CompactNowOptions,
  type CompactNowResult,
  type CompactOutput,
  type CompactStrategy,
} from "./compact/index.ts";
