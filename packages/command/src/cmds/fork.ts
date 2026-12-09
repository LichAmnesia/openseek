import type { Command, CommandResult } from "../types.ts";

const fork: Command = {
  name: "fork",
  description: "Fork this session into a new one; `/fork <n>` forks from message n (see /timeline).",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    return { kind: "action", payload: { action: "fork-session", data: { turn: ctx.args?.[0] } } };
  },
};

export default fork;
