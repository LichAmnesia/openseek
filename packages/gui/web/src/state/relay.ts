// Adapted from pingdotgg/t3code apps/web/src/state/relay.ts@962ed9cb (MIT). See NOTICE.
import { createRelayEnvironmentDiscoveryAtoms } from "@openseek-gui/client-runtime/state/relay";

import { connectionAtomRuntime } from "../connection/runtime";

export const relayEnvironmentDiscovery: ReturnType<typeof createRelayEnvironmentDiscoveryAtoms> =
  createRelayEnvironmentDiscoveryAtoms(connectionAtomRuntime);
