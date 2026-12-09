import type { Command, CommandResult } from "../types.ts";

const upgrade: Command = {
  name: "upgrade",
  description: "Show how to upgrade OpenSeek.",
  category: "diagnostics",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return {
      kind: "text",
      payload: { text: "to upgrade: `bun add -g openseek@latest` or `npm install -g openseek@latest`" },
    };
  },
};

export default upgrade;
