import type { Command, CommandResult } from "../types.ts";

const details: Command = {
  name: "details",
  description: "Toggle tool execution details in the transcript.",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "toggle-display", data: { key: "details" } } };
  },
};

export default details;
