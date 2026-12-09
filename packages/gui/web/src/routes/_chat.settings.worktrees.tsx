// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.worktrees.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { WorktreesSettingsPanel } from "../components/settings/WorktreesSettings";

export const Route = createFileRoute("/_chat/settings/worktrees")({
  component: WorktreesSettingsPanel,
});
