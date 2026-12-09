// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.chat.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { ChatSettingsPanel } from "../components/settings/SettingsPanels";

export const Route = createFileRoute("/_chat/settings/chat")({ component: ChatSettingsPanel });
