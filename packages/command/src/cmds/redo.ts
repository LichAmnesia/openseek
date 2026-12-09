import type { Command, CommandResult } from "../types.ts";

const redo: Command = {
  name: "redo",
  description: "Redo the message last removed by /undo, restoring its file changes.",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "redo-turn" } };
  },
};

export default redo;
