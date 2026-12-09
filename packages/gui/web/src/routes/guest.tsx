// Adapted from pingdotgg/t3code apps/web/src/routes/guest.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { GuestPage } from "../components/guest/GuestPage";

export const Route = createFileRoute("/guest")({
  component: GuestPage,
});
