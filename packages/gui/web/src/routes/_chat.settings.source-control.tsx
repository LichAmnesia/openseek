// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.source-control.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { SourceControlSettingsPanel } from "../components/settings/SourceControlSettings";

export const Route = createFileRoute("/_chat/settings/source-control")({
  component: SourceControlSettingsPanel,
});
