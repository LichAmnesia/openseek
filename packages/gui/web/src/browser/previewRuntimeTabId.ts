// Adapted from pingdotgg/t3code apps/web/src/browser/previewRuntimeTabId.ts@962ed9cb (MIT). See NOTICE.
import type { ScopedThreadRef } from "@openseek-gui/contracts";

/** Desktop ids must distinguish environments and server restarts; server tab ids are process-local. */
export function previewRuntimeTabId(
  threadRef: ScopedThreadRef,
  serverEpoch: string | null,
  tabId: string,
): string {
  return JSON.stringify([threadRef.environmentId, threadRef.threadId, serverEpoch, tabId]);
}
