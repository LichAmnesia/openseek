// Adapted from pingdotgg/t3code apps/web/src/components/diffs/useHideTestFiles.ts@962ed9cb (MIT). See NOTICE.
import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const HIDE_TEST_FILES_STORAGE_KEY = "t3code.diffHideTestFiles";

export function useHideTestFiles() {
  return useLocalStorage(HIDE_TEST_FILES_STORAGE_KEY, false, Schema.Boolean);
}
