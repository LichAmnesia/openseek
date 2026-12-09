// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.devices.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { DevicesSettingsPanel } from "../components/settings/IntegrationsSettings";

export const Route = createFileRoute("/_chat/settings/devices")({
  component: DevicesSettingsPanel,
});
