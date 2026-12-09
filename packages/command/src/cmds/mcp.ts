import { loadMcpConfig, setMcpServerDisabled } from "@openseek/mcp";
import type { Command, CommandContext, CommandResult } from "../types.ts";

function configOpts(ctx: CommandContext): { workspace: string; home?: string } {
  const home = ctx.state?.home;
  return { workspace: ctx.cwd ?? process.cwd(), ...(typeof home === "string" ? { home } : {}) };
}

const mcp: Command = {
  name: "mcp",
  aliases: ["mcps"],
  description: "List configured MCP servers; `/mcp enable|disable <name>` toggles one.",
  category: "skills",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const [sub, name] = ctx.args ?? [];
    if (sub === "enable" || sub === "disable") {
      if (!name) return { kind: "text", payload: { text: `usage: /mcp ${sub} <name>` } };
      const path = setMcpServerDisabled(name, sub === "disable", configOpts(ctx));
      const text = path ? `${name} ${sub}d in ${path}` : `unknown MCP server: ${name}`;
      return { kind: "text", payload: { text, data: { path } } };
    }
    if (sub !== undefined) return { kind: "text", payload: { text: "usage: /mcp [enable|disable <name>]" } };
    const servers = loadMcpConfig({ ...configOpts(ctx), includeDisabled: true });
    if (servers.length === 0) {
      return {
        kind: "text",
        payload: {
          text: "(no MCP servers configured — add them to ~/.openseek/mcp.json or .openseek/mcp.json)",
          data: { count: 0, servers: [] },
        },
      };
    }
    const lines = servers.map(
      (s) => `  - ${s.name} [${s.disabled ? "disabled" : "enabled"}] ${s.transport} ${s.command ?? s.url ?? ""}`.trimEnd(),
    );
    return { kind: "text", payload: { text: lines.join("\n"), data: { count: servers.length, servers } } };
  },
};

export default mcp;
