import type { Command, CommandResult } from "../types.ts";

const sessions: Command = {
  name: "sessions",
  aliases: ["resume", "continue"],
  description: "List saved sessions for this project; `/sessions <n|id>` switches to one.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    return { kind: "action", payload: { action: "sessions", data: { target: ctx.args?.[0] } } };
  },
};

export default sessions;
