// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.tools.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { ToolsSettingsPanel } from "../components/settings/ToolsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/tools")({ component: ToolsSettingsPanel });
