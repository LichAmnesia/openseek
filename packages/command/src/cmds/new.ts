import type { Command, CommandResult } from "../types.ts";

/** Same action as /clear (OpenCode aliases the two): the old session stays on disk. */
const newSession: Command = {
  name: "new",
  description: "Start a new session; the current one stays available via /sessions.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const before = ctx.session?.messages?.length ?? 0;
    if (ctx.session?.messages) ctx.session.messages.length = 0;
    return {
      kind: "action",
      payload: { action: "clear-history", text: "new session.", data: { cleared: before } },
    };
  },
};

export default newSession;
