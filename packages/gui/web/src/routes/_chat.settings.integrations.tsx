// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.integrations.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

// Renamed to /settings/browser; the settings route redirects old links.
export const Route = createFileRoute("/_chat/settings/integrations")({});
