import type { Command, CommandResult } from "../types.ts";

const exportCmd: Command = {
  name: "export",
  description: "Export the conversation to Markdown (default ./session-<id>.md) and open it in $EDITOR.",
  category: "session",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    return {
      kind: "action",
      payload: { action: "export-session", data: { path: ctx.args?.join(" ") || undefined } },
    };
  },
};

export default exportCmd;
