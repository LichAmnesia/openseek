// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.threads.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { ThreadsSettingsPanel } from "../components/settings/SettingsPanels";

export const Route = createFileRoute("/_chat/settings/threads")({
  component: ThreadsSettingsPanel,
});
