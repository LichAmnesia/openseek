// Adapted from pingdotgg/t3code apps/web/src/components/preview/previewEmptyStateLogic.ts@962ed9cb (MIT). See NOTICE.
import type { ProjectScript } from "@openseek-gui/contracts";

export function getConfiguredPreviewUrls(
  scripts: ReadonlyArray<ProjectScript> | undefined,
): ReadonlyArray<string> {
  return scripts?.flatMap((script) => (script.previewUrl ? [script.previewUrl] : [])) ?? [];
}
