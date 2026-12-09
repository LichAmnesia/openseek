// Adapted from pingdotgg/t3code apps/web/src/hooks/useHiddenNavigationEntries.ts@962ed9cb (MIT). See NOTICE.
import { OPTIONAL_NAVIGATION_ENTRIES } from "@openseek-gui/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES));
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
}
