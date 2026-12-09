// Adapted from pingdotgg/t3code packages/client-runtime/src/state/mcpGatewayRevision.ts@962ed9cb (MIT). See NOTICE.
import type { EnvironmentId } from "@openseek-gui/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

/**
 * Bumped after an environment's MCP gateway sign-in changes, which settings don't record, from
 * Settings or from a thread's Sign in card alike. Queries that show sign-in state or icons read it.
 */
export const mcpGatewayRevision = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

export const bumpMcpGatewayRevision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) => registry.update(mcpGatewayRevision(environmentId), (count) => count + 1);
