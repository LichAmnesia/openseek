// Adapted from pingdotgg/t3code apps/web/src/hooks/useNowSecond.ts@962ed9cb (MIT). See NOTICE.
import { secondTick } from "@openseek-gui/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function useNowSecond(): number {
  return useSyncExternalStore(secondTick.subscribe, secondTick.getSnapshot, secondTick.getSnapshot);
}
