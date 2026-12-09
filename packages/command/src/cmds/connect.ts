import { listProviders } from "@openseek/provider";
import type { Command, CommandResult } from "../types.ts";

const connect: Command = {
  name: "connect",
  description: "Add a provider and its API key; `/connect <provider>` skips the provider picker.",
  category: "auth",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const provider = ctx.args?.[0];
    if (provider && !listProviders().some((p) => p.id === provider)) {
      const ids = listProviders().map((p) => p.id).join(", ");
      return { kind: "text", payload: { text: `unknown provider '${provider}'. known: ${ids}` } };
    }
    return { kind: "action", payload: { action: "connect-provider", data: { provider } } };
  },
};

export default connect;
