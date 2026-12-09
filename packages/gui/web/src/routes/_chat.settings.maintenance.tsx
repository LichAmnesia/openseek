// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.maintenance.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { MaintenanceSettingsPanel } from "../components/settings/SettingsPanels";

export const Route = createFileRoute("/_chat/settings/maintenance")({
  component: MaintenanceSettingsPanel,
});
