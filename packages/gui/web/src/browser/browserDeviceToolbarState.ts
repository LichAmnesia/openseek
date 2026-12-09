// Adapted from pingdotgg/t3code apps/web/src/browser/browserDeviceToolbarState.ts@962ed9cb (MIT). See NOTICE.
import type { PreviewViewportSetting } from "@openseek-gui/contracts";

export async function commitViewportAndAspectRatio(
  setting: PreviewViewportSetting,
  aspectRatio: number | null,
  onChange: (setting: PreviewViewportSetting) => Promise<void>,
  onAspectRatioChange: (aspectRatio: number | null) => void,
): Promise<void> {
  await onChange(setting);
  onAspectRatioChange(aspectRatio);
}
