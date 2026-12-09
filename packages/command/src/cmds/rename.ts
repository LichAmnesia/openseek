import { resolve } from "node:path";
import type { Command, CommandResult } from "../types.ts";

const rename: Command = {
  name: "rename",
  description: "Rename this session (`/rename <title>`); `/rename <existing-path> <to>` runs `git mv`.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const args = ctx.args ?? [];
    if (args.length === 0) {
      return { kind: "text", payload: { text: "usage: /rename <title> or /rename <existing-path> <to>" } };
    }
    const [from, to] = args;
    const fs = await import("node:fs");
    if (args.length === 2 && from && to && ctx.spawn && fs.existsSync(resolve(ctx.cwd ?? process.cwd(), from))) {
      const r = await ctx.spawn(["git", "mv", from, to], { cwd: ctx.cwd });
      return {
        kind: "text",
        payload: {
          text: r.exitCode === 0 ? `renamed ${from} → ${to}` : `failed: ${r.stderr}`,
          data: { exitCode: r.exitCode },
        },
      };
    }
    return { kind: "action", payload: { action: "rename-session", data: { title: args.join(" ") } } };
  },
};

export default rename;
