// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.snap-shot.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { SnapShotSettings } from "../components/settings/SnapShotSettings";

function SettingsSnapShotRoute() {
  return <SnapShotSettings />;
}

export const Route = createFileRoute("/_chat/settings/snap-shot")({
  component: SettingsSnapShotRoute,
});
