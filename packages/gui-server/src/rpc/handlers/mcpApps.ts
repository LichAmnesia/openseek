// mcpApps.*: what an MCP app's frame asks its server for (upstream McpAppRequests), and
// provider.mcpSignIn.*, which openseek leaves to the provider's own CLI.
import { ProviderMcpSignInError } from "@openseek-gui/contracts";

import type { McpApps } from "../../orch2/mcpApps.ts";
import type { PlainHandlers } from "../server.ts";

export function mcpAppHandlers(apps: McpApps): PlainHandlers {
  return {
    "mcpApps.callTool": (input: never) => apps.callTool(input),
    "mcpApps.toolInfo": (input: never) => apps.toolInfo(input),
    "mcpApps.readResource": (input: never) => apps.readResource(input),
    "mcpApps.updateModelContext": async (input: never) => {
      await apps.updateModelContext(input);
    },
    // A provider session's MCP servers sign in inside that provider; openseek starts a CLI per
    // turn and holds no session to finish an OAuth flow in, so it points at the CLI instead.
    "provider.mcpSignIn.start": async (input: { server: string }) => {
      throw new ProviderMcpSignInError({
        server: input.server,
        detail: `Sign in to ${input.server} from the provider's CLI (claude: /mcp, codex: codex mcp login ${input.server}), then send the message again.`,
      });
    },
    "provider.mcpSignIn.complete": async (input: { server: string }) => {
      throw new ProviderMcpSignInError({
        server: input.server,
        detail: `Sign-in for ${input.server} was not started here.`,
      });
    },
  };
}
