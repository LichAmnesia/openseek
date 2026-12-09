import type { Command, CommandResult } from "../types.ts";

const account: Command = {
  name: "account",
  aliases: ["org", "orgs", "switch-org"],
  description: "Display the active account / user.",
  category: "auth",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const acct = ctx.state?.account;
    if (acct === undefined || acct === null || acct === "") {
      return {
        kind: "text",
        payload: {
          text: `account: (anonymous) — OpenSeek has no login of its own; provider: ${String(ctx.state?.currentProvider ?? "unset")} (keys come from config or env, see /connect)`,
          data: { account: null },
        },
      };
    }
    return {
      kind: "text",
      payload: { text: `account: ${String(acct)}`, data: { account: acct } },
    };
  },
};

export default account;
