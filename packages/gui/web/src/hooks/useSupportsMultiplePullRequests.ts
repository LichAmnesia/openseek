// Adapted from pingdotgg/t3code apps/web/src/hooks/useSupportsMultiplePullRequests.ts@962ed9cb (MIT). See NOTICE.
import type { EnvironmentId } from "@openseek-gui/contracts";
import { useServerConfigs } from "~/state/entities";

export function useSupportsMultiplePullRequests(environmentId: EnvironmentId | null): boolean {
  const configs = useServerConfigs();
  return environmentId !== null && configs.get(environmentId) !== undefined;
}
