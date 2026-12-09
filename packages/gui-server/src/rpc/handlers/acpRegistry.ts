// server.*AcpRegistry*: the registry catalog, and what OpenSeek's ACP adapter offers for a
// registry agent. Session listing, model-provider setup and agent logout need ACP methods the
// adapter does not speak yet, so they answer with the contract's "unsupported" reasons.
import { AcpRegistryOperationError } from "@openseek-gui/contracts";

import type { AcpRegistry } from "../../orch2/acpRegistry.ts";
import type { PlainHandlers } from "../server.ts";

const unsupported = (reason: ConstructorParameters<typeof AcpRegistryOperationError>[0]["reason"], message: string) =>
  async () => {
    throw new AcpRegistryOperationError({ reason, message });
  };

export function acpRegistryHandlers(registry: AcpRegistry, onChanged: () => void): PlainHandlers {
  return {
    "server.searchAcpRegistry": async (input: { query: string; limit?: number }) => registry.search(input),
    "server.prepareAcpRegistryAgent": async (input: { agentId: string }) => {
      const result = await registry.prepare(input);
      onChanged();
      return result;
    },
    "server.uninstallAcpRegistryManagedBinary": async (input: { agentId: string }) => {
      const result = registry.uninstallManagedBinary(input);
      onChanged();
      return result;
    },
    "server.acceptAcpRegistryUrlAuth": async () => ({ accepted: false }),
    "server.listAcpRegistrySessions": unsupported(
      "session_list_unsupported",
      "OpenSeek cannot list this agent's own sessions yet.",
    ),
    "server.importAcpRegistrySession": unsupported(
      "session_resume_unsupported",
      "OpenSeek cannot import this agent's own sessions yet.",
    ),
    "server.deleteAcpRegistrySession": unsupported(
      "session_delete_unsupported",
      "OpenSeek cannot delete this agent's own sessions yet.",
    ),
    "server.listAcpRegistryProviders": unsupported("providers_unsupported", "This agent's model providers are set up in the agent itself."),
    "server.setAcpRegistryProvider": unsupported("providers_unsupported", "This agent's model providers are set up in the agent itself."),
    "server.disableAcpRegistryProvider": unsupported("providers_unsupported", "This agent's model providers are set up in the agent itself."),
    "server.logoutAcpRegistry": unsupported("logout_unsupported", "The ACP agent does not advertise logout."),
  };
}
