// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.usage.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";

export const Route = createFileRoute("/_chat/usage")({
  component: UsagePage,
});
