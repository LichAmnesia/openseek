// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.keybindings.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { KeybindingsSettingsPanel } from "../components/settings/KeybindingsSettings";

export const Route = createFileRoute("/_chat/settings/keybindings")({
  component: KeybindingsSettingsPanel,
});
