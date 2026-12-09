// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.open-source-licenses.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

import { OpenSourceLicensesPanel } from "../components/settings/OpenSourceLicenses";

export const Route = createFileRoute("/_chat/settings/open-source-licenses")({
  component: OpenSourceLicensesPanel,
});
