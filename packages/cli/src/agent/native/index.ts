// Native agent providers: claude (Claude Code CLI), codex (codex app-server), acp (grok, agy, any ACP agent).
// See runner.ts for the lifecycle and the red line (the CLIs authenticate themselves; OpenSeek never reads their
// tokens or calls vendor APIs).

import { acpAdapter } from "./acp.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import type { NativeAdapter, NativeSpec } from "./types.ts";

export { runNative } from "./runner.ts";
export { parseNativeModel } from "./spec.ts";
export { isNativeProvider, NATIVE_PROVIDERS, type NativeProvider } from "./types.ts";

export function realAdapter(spec: NativeSpec): NativeAdapter {
  if (spec.provider === "claude") return claudeAdapter(spec);
  if (spec.provider === "codex") return codexAdapter(spec);
  return acpAdapter(spec);
}

/**
 * Policies a native run cannot honour: refuse them loudly instead of ignoring them. Null when fine.
 * claude: every Bash call goes through a PreToolUse hook running OpenSeek's command policy; sandbox "require" fails
 *   the run if Claude Code's sandbox is unavailable. Everything is enforceable.
 * codex / acp: only what the agent itself enforces (codex sandbox; ACP agents ask only for the calls THEY consider
 *   risky — grok runs `cat` without asking). So explicit deny globs and opt-in rules are refused; Fleet's default
 *   no-delete stays as an instruction (+ ACP refuses the delete/move/rm calls the agent does ask about).
 */
export function nativePolicyProblem(
  provider: string,
  p: { sandbox?: string; denyCommands?: string[]; enableRules?: string[] },
): string | null {
  if (provider === "claude") return null;
  if (p.denyCommands !== undefined && !Array.isArray(p.denyCommands))
    return "policy.denyCommands must be a list";
  if (p.enableRules !== undefined && !Array.isArray(p.enableRules))
    return "policy.enableRules must be a list";
  if (p.denyCommands?.length)
    return `provider ${provider} cannot guarantee denyCommands (the agent decides which commands it asks about); use provider claude`;
  const rules = (p.enableRules ?? []).filter((r) => r !== "no-delete");
  if (rules.length)
    return `provider ${provider} cannot enforce command rules ${rules.join(", ")}; use provider claude`;
  if (provider === "acp" && p.sandbox === "require")
    return 'provider acp: sandbox "require" cannot be guaranteed (use claude or codex)';
  return null;
}
