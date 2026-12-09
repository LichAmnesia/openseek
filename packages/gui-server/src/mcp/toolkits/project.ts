// openseek_project_*: projects for a thread's agents (upstream apps/server/src/mcp/toolkits/project
// @962ed9cb, minus its thread tools). Projects live in the OrchStore and change through the same
// RPC methods the GUI uses (projects.mutate, projects.createNew, sourceControl.cloneRepository).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  clampedPositiveInt,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  ProjectCreatePayload,
  ProjectId,
  ProjectUpdatePayload,
  type ServerSettings,
  SourceControlCloneRepositoryInput,
} from "@openseek-gui/contracts";
import { resolveProjectScripts } from "@openseek-gui/shared/projectScripts";
import { resolveProjectSettings } from "@openseek-gui/shared/projectSettings";
import * as Schema from "effect/Schema";

import { type McpToolDefinition, McpToolError, type RpcCall } from "../server.ts";
import {
  type CallerLookup,
  call,
  defineTool,
  failureText,
  hints,
  readSettings,
  requireEnvironmentWriter,
  requireThisEnvironment,
  structured,
} from "./common.ts";

type ProjectRecord = Record<string, unknown> & { readonly id: string; readonly workspaceRoot: string };

export interface ProjectToolsDeps {
  /** In-process RPC, as the GUI calls it. */
  readonly rpc: RpcCall;
  /** Live (not deleted) projects in their wire form (store.ts projectRecord), oldest first. */
  readonly listProjects: () => ReadonlyArray<Record<string, unknown>>;
  readonly caller: CallerLookup;
  /** Whether a project is the built-in scratch project ("No project"). */
  readonly isScratchProject: (projectId: string) => boolean;
}

// Fields upstream's project service keeps that OpenSeek's projects.mutate does not.
const UNSUPPORTED_UPDATE_FIELDS = [
  "autoPull",
  "projectIcon",
  "faviconPath",
  "defaultThreadEnvMode",
  "trackedFolders",
] as const;

/** Settings, not the project record, hold the default model and actions that new threads use. */
function withSavedProjectSettings(settings: ServerSettings | null) {
  return (project: Record<string, unknown>) => {
    if (settings === null) return project;
    const record = project as never as Parameters<typeof resolveProjectScripts>[1] & ProjectRecord;
    const resolved = resolveProjectSettings(settings, record.id as never, record as never);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, record),
    };
  };
}

const projectFailure = (cause: unknown) => {
  const message = failureText(cause);
  if (/^Project .* not found\.$/.test(message)) return new McpToolError("The project was not found.");
  if (message === "Project still has threads.")
    return new McpToolError("The project is not empty; force=true is required to delete it.");
  return new McpToolError(message);
};

export function projectTools(deps: ProjectToolsDeps): McpToolDefinition[] {
  const { rpc } = deps;
  const live = () => deps.listProjects() as ReadonlyArray<ProjectRecord>;
  const find = (projectId: string) => live().find((project) => project.id === projectId);
  const require = (projectId: string) => {
    const project = find(projectId);
    if (!project) throw new McpToolError("The project was not found.");
    return project;
  };
  const settingsApplied = async () => withSavedProjectSettings(await readSettings(rpc));
  // The project is already committed, so a failed Settings read must not report the write as failed.
  const settingsAppliedAfterWrite = () => settingsApplied().catch(() => withSavedProjectSettings(null));
  const mutate = async (mutation: Record<string, unknown>) => {
    try {
      return await rpc<Record<string, unknown>>("projects.mutate", {
        commandId: randomUUID(),
        ...mutation,
      });
    } catch (cause) {
      throw projectFailure(cause);
    }
  };

  return [
    defineTool({
      name: "openseek_project_list",
      title: "List projects",
      description: "List projects. Pages can shift.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        cursor: Schema.optional(NonNegativeInt),
        limit: Schema.optional(clampedPositiveInt(100)),
      }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async (input) => {
        await requireThisEnvironment(rpc, input.environmentId);
        const all = live();
        const start = input.cursor ?? 0;
        const end = start + (input.limit ?? 20);
        const apply = await settingsApplied();
        return structured({
          projects: all.slice(start, end).map(apply),
          nextCursor: end < all.length ? end : null,
        });
      },
    }),
    defineTool({
      name: "openseek_project_read",
      title: "Read project",
      description: "Read one project: workspace and saved scripts.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        projectId: ProjectId,
      }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async (input) => {
        await requireThisEnvironment(rpc, input.environmentId);
        return structured((await settingsApplied())(require(input.projectId)));
      },
    }),
    defineTool({
      name: "openseek_project_create",
      title: "Create project",
      description:
        "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `openseek_project_clone` if needed.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        ...ProjectCreatePayload.fields,
        workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
      }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async ({ environmentId, workspaceRoot, ...input }, caller) => {
        await requireThisEnvironment(rpc, environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            throw new McpToolError(
              "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with openseek_project_update.",
            );
          const created = await call<{ projectId: string; commitError?: string }>(
            rpc,
            "projects.createNew",
            { name: input.title },
          );
          const project = find(created.projectId);
          if (!project) throw new McpToolError("The project was created but could not be read back.");
          return structured({
            ...(await settingsAppliedAfterWrite())(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          });
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          throw new McpToolError(
            "Creating a project does not set its default model; set defaultModelSelection afterwards with openseek_project_update.",
          );
        if ((input.trackedFolders?.length ?? 0) > 0)
          throw new McpToolError(
            "OpenSeek projects do not track extra folders yet; omit trackedFolders.",
          );
        if (!isAbsolute(workspaceRoot))
          throw new McpToolError("workspaceRoot must be an absolute path.");
        if (live().some((project) => project.workspaceRoot === workspaceRoot))
          throw new McpToolError("The workspace is already registered to a project.");
        if (input.createWorkspaceRootIfMissing !== true && !existsSync(workspaceRoot))
          throw new McpToolError(
            `${workspaceRoot} does not exist. Pass createWorkspaceRootIfMissing: true to create it.`,
          );
        const created = await mutate({
          type: "project.create",
          projectId: randomUUID(),
          title: input.title,
          workspaceRoot,
          ...(input.createWorkspaceRootIfMissing === undefined
            ? {}
            : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
          ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        });
        return structured((await settingsAppliedAfterWrite())(created));
      },
    }),
    defineTool({
      name: "openseek_project_update",
      title: "Update project",
      description: "Update one project's settings. Omitted fields are unchanged.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        projectId: ProjectId,
        ...ProjectUpdatePayload.fields,
      }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async ({ environmentId, projectId, ...input }, caller) => {
        await requireThisEnvironment(rpc, environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        const unsupported = UNSUPPORTED_UPDATE_FIELDS.filter((field) => input[field] !== undefined);
        if (unsupported.length > 0)
          throw new McpToolError(
            `OpenSeek projects cannot set ${unsupported.join(", ")} yet; omit ${unsupported.length === 1 ? "it" : "them"}.`,
          );
        require(projectId);
        const updated = await mutate({ type: "project.update", projectId, ...input });
        return structured((await settingsAppliedAfterWrite())(updated));
      },
    }),
    defineTool({
      name: "openseek_project_delete",
      title: "Delete project",
      description: "Delete one project. Nonempty needs `force: true`. Folder on disk stays.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        projectId: ProjectId,
        force: Schema.optionalKey(Schema.Boolean),
      }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async (input, caller) => {
        await requireThisEnvironment(rpc, input.environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        if (deps.isScratchProject(input.projectId))
          throw new McpToolError(
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
          );
        const deleted = await mutate({
          type: "project.delete",
          projectId: input.projectId,
          ...(input.force === undefined ? {} : { force: input.force }),
        });
        // A clone still running into the deleted project stops, as upstream's mutation does.
        await rpc("projectClone.cancel", { projectId: input.projectId }).catch(() => undefined);
        return structured(deleted);
      },
    }),
    defineTool({
      name: "openseek_project_clone",
      title: "Clone repository",
      description:
        "Clone a repository (`destinationPath` new or empty). Register after with `openseek_project_create`, with the same `environmentId`.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        ...SourceControlCloneRepositoryInput.fields,
      }),
      annotations: hints({ openWorld: true }),
      capability: "orchestration",
      handler: async ({ environmentId, ...input }, caller) => {
        await requireThisEnvironment(rpc, environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        return structured(await call(rpc, "sourceControl.cloneRepository", input));
      },
    }),
  ];
}
