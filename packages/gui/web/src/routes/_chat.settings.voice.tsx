// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.voice.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { VoiceSettingsPanel } from "../components/settings/VoiceSettingsPanel";

export const Route = createFileRoute("/_chat/settings/voice")({
  component: VoiceSettingsPanel,
});
