import type { Command, CommandResult } from "../types.ts";

const editor: Command = {
  name: "editor",
  description: "Compose a message in $VISUAL / $EDITOR; the result lands in the composer.",
  category: "ide",
  isStub: false,
  async handle(): Promise<CommandResult> {
    return { kind: "action", payload: { action: "open-editor" } };
  },
};

export default editor;
