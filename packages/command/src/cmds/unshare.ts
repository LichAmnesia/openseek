import type { Command, CommandResult } from "../types.ts";

const unshare: Command = {
  name: "unshare",
  description: "Delete the local file written by /share for this session.",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "unshare-session" } };
  },
};

export default unshare;
