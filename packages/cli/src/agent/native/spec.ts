// Which agent a native run talks to, from run.provider + run.model:
//
//   provider "claude"  model "" | "<claude model>"           claude -p (stream-json), default claude-opus-5-5
//   provider "codex"   model "" | "<codex model>"            codex app-server, default = the user's codex config
//   provider "acp"     model "<agent>[/<model>]"            any Agent Client Protocol agent: grok, agy, or one
//                                                            listed in ~/.openseek/acp-agents.json
//
// ~/.openseek/acp-agents.json: { "<name>": { "command": ["bin", "arg", …], "model": "<default model>" } }

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isNativeProvider, type NativeSpec } from "./types.ts";

export interface AcpAgentDef {
  command: string[];
  model?: string;
  /** The agent's own OS sandbox, chosen by an env var: profile for write stages / read-only stages. */
  sandbox?: { env: string; write: string; readOnly: string };
}

export const BUILTIN_ACP_AGENTS: Record<string, AcpAgentDef> = {
  // The user's grok config may say permission_mode = "always-approve": then grok never asks over ACP and our policy
  // answers are skipped. Force "default" so every tool call is asked; GROK_SANDBOX picks a built-in sandbox profile.
  grok: {
    command: ["grok", "--permission-mode", "default", "agent", "stdio"],
    sandbox: { env: "GROK_SANDBOX", write: "workspace", readOnly: "read-only" },
  },
  agy: { command: ["agy", "acp", "--disable-telemetry"], model: "gemini-3.8-flash-high" },
};
const ALIASES: Record<string, string> = { antigravity: "agy", gemini: "agy" };

export const CLAUDE_DEFAULT_MODEL = "claude-opus-5-5";

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_RE = /^[\w.:[\]-]{1,80}$/;

export function acpAgentsPath(env: Record<string, string | undefined> = process.env): string {
  return env.OPENSEEK_ACP_AGENTS ?? join(homedir(), ".openseek", "acp-agents.json");
}

/** Built-ins plus the user's file (user entries win). A broken file is an error, not silently ignored. */
export function acpAgents(
  env: Record<string, string | undefined> = process.env,
): Record<string, AcpAgentDef> {
  let raw: string;
  try {
    raw = readFileSync(acpAgentsPath(env), "utf8");
  } catch {
    return { ...BUILTIN_ACP_AGENTS };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${acpAgentsPath(env)}: not valid JSON (${(e as Error).message})`);
  }
  const out: Record<string, AcpAgentDef> = { ...BUILTIN_ACP_AGENTS };
  for (const [name, def] of Object.entries((parsed ?? {}) as Record<string, unknown>)) {
    const d = def as AcpAgentDef;
    if (
      !NAME_RE.test(name) ||
      !Array.isArray(d?.command) ||
      !d.command.length ||
      d.command.some((c) => typeof c !== "string" || !c)
    )
      throw new Error(
        `${acpAgentsPath(env)}: agent '${name}' needs a lowercase name and a non-empty "command" array`,
      );
    const sb = d.sandbox as AcpAgentDef["sandbox"] | undefined;
    if (
      sb !== undefined &&
      (typeof sb !== "object" ||
        !sb ||
        ![sb.env, sb.write, sb.readOnly].every((v) => typeof v === "string" && v))
    )
      throw new Error(
        `${acpAgentsPath(env)}: agent '${name}' sandbox needs string env, write and readOnly`,
      );
    out[name] = {
      command: d.command,
      ...(typeof d.model === "string" && d.model ? { model: d.model } : {}),
      ...(sb ? { sandbox: { env: sb.env, write: sb.write, readOnly: sb.readOnly } } : {}),
    };
  }
  return out;
}

/** Validate run.provider/run.model for a native provider. Throws a message fit for the CLI. */
export function parseNativeModel(
  provider: string,
  model: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): NativeSpec {
  if (!isNativeProvider(provider)) throw new Error(`not a native provider: ${provider}`);
  const m = (model ?? "").trim();
  if (provider === "t3") return fromT3(m, env);
  if (provider === "claude" || provider === "codex") {
    if (m && !MODEL_RE.test(m))
      throw new Error(`${provider} model '${m}' has unexpected characters`);
    return {
      provider,
      agent: provider,
      model: m || (provider === "claude" ? CLAUDE_DEFAULT_MODEL : null),
    };
  }
  const [rawName = "", ...rest] = m.split("/");
  const name = ALIASES[rawName] ?? rawName;
  const agents = acpAgents(env);
  const def = agents[name];
  if (!def)
    throw new Error(
      `acp model must be <agent>[/<model>] with agent one of ${Object.keys(agents).join("|")} (got '${m}')`,
    );
  const sub = rest.join("/");
  if (sub && !MODEL_RE.test(sub)) throw new Error(`acp model '${sub}' has unexpected characters`);
  return { provider, agent: name, model: sub || def.model || null };
}

/**
 * T3 Code is retired: `provider: "t3", model: "codex|claude|grok[/<model>]"` (old pipelines, old habits) runs on the
 * same agent natively. T3's grok model id "grok-build" means the agent's default.
 */
function fromT3(m: string, env: Record<string, string | undefined>): NativeSpec {
  const r = /^(codex|claude|grok)(?:\/([\w.:[\]-]+))?$/.exec(m);
  if (!r) throw new Error(`t3 model must be codex|claude|grok, optionally /<model> (got '${m}')`);
  const sub = r[2];
  if (r[1] === "claude") return parseNativeModel("claude", sub ?? "", env);
  if (r[1] === "codex") return parseNativeModel("codex", sub ?? "", env);
  return parseNativeModel("acp", sub && sub !== "grok-build" ? `grok/${sub}` : "grok", env);
}

export function specLabel(s: NativeSpec): string {
  if (s.provider === "acp") return s.model ? `${s.agent}/${s.model}` : s.agent;
  return s.model ?? "default";
}
