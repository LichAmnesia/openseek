import type { Command, CommandResult } from "../types.ts";

const timeline: Command = {
  name: "timeline",
  description: "List this session's messages; `/timeline <n>` jumps the transcript to one.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    return { kind: "action", payload: { action: "timeline", data: { turn: ctx.args?.[0] } } };
  },
};

export default timeline;
