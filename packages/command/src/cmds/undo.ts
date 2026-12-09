import type { Command, CommandResult } from "../types.ts";

const undo: Command = {
  name: "undo",
  description: "Undo the last message: drops it and its responses and reverts file changes (git repos).",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "undo-turn" } };
  },
};

export default undo;
