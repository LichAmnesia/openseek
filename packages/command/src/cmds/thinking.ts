import type { Command, CommandResult } from "../types.ts";

const thinking: Command = {
  name: "thinking",
  aliases: ["toggle-thinking"],
  description: "Toggle the visibility of thinking blocks (display only; use /effort or /variants for reasoning).",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "toggle-display", data: { key: "thinking" } } };
  },
};

export default thinking;
