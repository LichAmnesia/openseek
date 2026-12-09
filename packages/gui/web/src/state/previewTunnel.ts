// Adapted from pingdotgg/t3code apps/web/src/state/previewTunnel.ts@962ed9cb (MIT). See NOTICE.
import { createPreviewTunnelUrlReader } from "@openseek-gui/client-runtime/state/previewTunnel";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

/** The environment's tunnel WebSocket URL with a live media ticket, or null when unreachable. */
export const readPreviewTunnelUrl = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});
