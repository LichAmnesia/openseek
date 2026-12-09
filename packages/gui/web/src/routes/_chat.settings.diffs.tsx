// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.diffs.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { DiffsSettingsPanel } from "../components/settings/SettingsPanels";

export const Route = createFileRoute("/_chat/settings/diffs")({ component: DiffsSettingsPanel });
