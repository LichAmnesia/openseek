import type { Command, CommandResult } from "../types.ts";

const share: Command = {
  name: "share",
  description: "Share this session as a local Markdown file (no cloud) and print its path.",
  category: "session",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "share-session" } };
  },
};

export default share;
