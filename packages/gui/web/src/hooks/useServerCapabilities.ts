import { useMemo } from "react";

import { useServerConfigs } from "../state/entities";
import { resolveServerCapabilities, type ServerRpcCapabilities } from "./serverCapabilities";

/**
 * The server-declared capability table for the connected environments. Entries of
 * namespaces the server does not support are hidden with this.
 */
export function useServerCapabilities(): ServerRpcCapabilities {
  const configs = useServerConfigs();
  return useMemo(() => resolveServerCapabilities(configs.values()), [configs]);
}

export {
  SERVER_RPC_NAMESPACES,
  filterSettingsSearchItemsByCapabilities,
  isSettingsPathSupported,
  readServerCapabilities,
  resolveServerCapabilities,
  SETTINGS_PATH_CAPABILITIES,
} from "./serverCapabilities";
export type { ServerRpcCapabilities, ServerRpcNamespace } from "./serverCapabilities";
