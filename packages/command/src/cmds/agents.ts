import type { Command, CommandResult } from "../types.ts";

// OpenSeek's primary "agents" are its tool modes; sub-agent profiles are only
// listed when a host has registered some in ctx.state.agents.
const MODES = {
  agent: "default: tools with approval prompts",
  plan: "read-only tools, no edits or exec",
  yolo: "all tools, no approval prompts",
} as const;
type Mode = keyof typeof MODES;

const agents: Command = {
  name: "agents",
  description: "List agents (plan, agent, yolo) and sub-agent profiles; `/agents <name>` switches.",
  category: "agent",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const wanted = ctx.args?.[0];
    if (wanted !== undefined) {
      if (!Object.hasOwn(MODES, wanted)) {
        return { kind: "text", payload: { text: `unknown agent '${wanted}' — use ${Object.keys(MODES).join(", ")}.` } };
      }
      const mode = wanted as Mode;
      if (ctx.session) ctx.session.mode = mode;
      return { kind: "action", payload: { action: "set-mode", text: `agent → ${mode}`, data: { mode } } };
    }
    const current = ctx.session?.mode ?? "agent";
    const modes = (Object.keys(MODES) as Mode[]).map(
      (m) => `  ${m === current ? "*" : " "} ${m.padEnd(6)} ${MODES[m]}`,
    );
    const list = ctx.state?.agents as string[] | undefined;
    const subs =
      Array.isArray(list) && list.length > 0
        ? list.map((a) => `    - ${a}`)
        : ["    (no sub-agent profiles registered)"];
    return {
      kind: "text",
      payload: {
        text: `agents:\n${modes.join("\n")}\n  sub-agents:\n${subs.join("\n")}`,
        data: { list: list ?? [], modes: Object.keys(MODES), current },
      },
    };
  },
};

export default agents;
