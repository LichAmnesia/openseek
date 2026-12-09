// Adapted from pingdotgg/t3code apps/web/src/components/chat/ComposerServerUpdateStatus.tsx@962ed9cb (MIT). See NOTICE.
import type { ServerUpdateState } from "@openseek-gui/client-runtime/state/server";
import { CircleAlertIcon, DownloadIcon } from "lucide-react";

// Static on purpose: the title says when an update is running, and spinners repaint every frame.
export function ComposerServerUpdateIcon({
  status,
}: {
  readonly status: ServerUpdateState["status"];
}) {
  if (status === "failed") {
    return <CircleAlertIcon aria-hidden className="text-error" />;
  }
  return <DownloadIcon aria-hidden />;
}
