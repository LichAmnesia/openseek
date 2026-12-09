// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.labs.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { LabsSettingsPanel } from "../components/settings/LabsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/labs")({ component: LabsSettingsPanel });
