import type { Command, CommandResult } from "../types.ts";

const READ_ONLY = new Set(["status", "jobs", "holds", "report"]);

const fleet: Command = {
  name: "fleet",
  description: "Show Fleet state (`/fleet [status|jobs|holds|report] [name]`); root actions stay on `openseek fleet`.",
  category: "diagnostics",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const args = ctx.args ?? [];
    const [first, ...rest] = args;
    const argv = first && READ_ONLY.has(first) ? [first, ...rest] : first && !first.startsWith("-") && rest.length === 0 ? ["status", first] : null;
    if (first && !argv) {
      return { kind: "text", payload: { text: "usage: /fleet [status|jobs|holds|report] [name]; run root actions with `openseek fleet act`" } };
    }
    if (!ctx.spawn) return { kind: "text", payload: { text: "/fleet: no process runner in this host; use `openseek fleet status`" } };
    const entry = process.argv[1];
    const cmd = [process.execPath, ...(entry ? [entry] : []), "fleet", ...(argv ?? ["status"])];
    const r = await ctx.spawn(cmd, { cwd: ctx.cwd });
    return {
      kind: "text",
      payload: { text: (r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trimEnd() || "(no output)", data: { exitCode: r.exitCode } },
    };
  },
};

export default fleet;
