// Adapted from pingdotgg/t3code apps/web/src/hooks/useNowMinute.ts@962ed9cb (MIT). See NOTICE.
import { minuteTick } from "@openseek-gui/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function useNowMinute(): string {
  return useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot);
}
