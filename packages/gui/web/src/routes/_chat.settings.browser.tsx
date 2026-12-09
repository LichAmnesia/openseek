// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.browser.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { BrowserSettingsPanel } from "../components/settings/IntegrationsSettings";

export const Route = createFileRoute("/_chat/settings/browser")({
  component: BrowserSettingsPanel,
});
