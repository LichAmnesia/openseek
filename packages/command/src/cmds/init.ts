import { join } from "node:path";
import type { Command, CommandResult } from "../types.ts";

// Prompt authored for OpenSeek; only the idea of /init comes from OpenCode.
function initPrompt(extra: string): string {
  const lines = [
    "Create or update AGENTS.md at the repository root so future coding agents can work here without re-discovering the project.",
    "First read the README, build/test configuration, CI workflows, and any existing CLAUDE.md, .cursorrules or AGENTS.md.",
    "Then write a short file covering: what the project is, the exact build/lint/test commands (including how to run a single test), the architecture a newcomer cannot infer from one file, and conventions that differ from defaults.",
    "Only state what you verified in the repo. Skip generic advice. If AGENTS.md exists, improve it in place instead of replacing it.",
  ];
  if (extra) lines.push(`Additional instructions: ${extra}`);
  return lines.join("\n");
}

const init: Command = {
  name: "init",
  description: "Guided AGENTS.md setup; also scaffolds .openseek/ in the project.",
  category: "skills",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const fs = await import("node:fs");
    const cwd = ctx.cwd ?? process.cwd();
    const dir = join(cwd, ".openseek");
    const created: string[] = [];
    for (const sub of ["", "skills", "plugins", "config"]) {
      const p = sub ? join(dir, sub) : dir;
      if (!fs.existsSync(p)) {
        fs.mkdirSync(p, { recursive: true });
        created.push(p);
      }
    }
    const extra = ctx.args?.join(" ") ?? "";
    return {
      kind: "action",
      payload: {
        action: "submit-prompt",
        text: created.length === 0 ? `.openseek already present at ${dir}` : `created:\n${created.join("\n")}`,
        data: {
          created,
          root: dir,
          prompt: initPrompt(extra),
          display: extra ? `/init ${extra}` : "/init",
        },
      },
    };
  },
};

export default init;
