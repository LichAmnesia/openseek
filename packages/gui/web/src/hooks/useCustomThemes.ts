// Adapted from pingdotgg/t3code apps/web/src/hooks/useCustomThemes.ts@962ed9cb (MIT). See NOTICE.
import { useSyncExternalStore } from "react";

import { getCustomThemes, subscribeToCustomThemes } from "../themePalette";

const EMPTY_CUSTOM_THEMES: readonly [] = [];

export function useCustomThemes() {
  return useSyncExternalStore(subscribeToCustomThemes, getCustomThemes, () => EMPTY_CUSTOM_THEMES);
}
