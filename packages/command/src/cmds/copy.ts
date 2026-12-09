import type { Command, CommandResult } from "../types.ts";

const copy: Command = {
  name: "copy",
  description: "Copy the last assistant message to the clipboard; `/copy all` copies the whole transcript.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    if (ctx.args?.[0] === "all") {
      return { kind: "action", payload: { action: "copy-transcript" } };
    }
    const last = ctx.session?.messages?.at(-1);
    return {
      kind: "action",
      payload: {
        action: "copy-last",
        text: last ? "copying last assistant message…" : "no messages to copy.",
        data: { hasMessage: Boolean(last) },
      },
    };
  },
};

export default copy;
