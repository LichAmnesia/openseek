import type { Command, CommandResult } from "../types.ts";

const timestamps: Command = {
  name: "timestamps",
  aliases: ["toggle-timestamps"],
  description: "Toggle message timestamps in the transcript.",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "toggle-display", data: { key: "timestamps" } } };
  },
};

export default timestamps;
