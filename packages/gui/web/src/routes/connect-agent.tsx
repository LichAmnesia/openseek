// Adapted from pingdotgg/t3code apps/web/src/routes/connect-agent.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { ConnectAgentSurface } from "../components/auth/ConnectAgentSurface";

export const Route = createFileRoute("/connect-agent")({
  component: ConnectAgentSurface,
});
