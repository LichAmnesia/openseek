// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.settings.projects.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";
import { ProjectsSettings } from "../components/settings/ProjectsSettings";

export const Route = createFileRoute("/_chat/settings/projects")({
  component: ProjectsSettings,
});
