// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.beta.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

// Renamed to /settings/labs; the settings route redirects old links.
export const Route = createFileRoute("/_chat/settings/beta")({});
