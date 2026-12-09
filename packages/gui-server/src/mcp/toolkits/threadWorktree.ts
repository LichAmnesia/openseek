// openseek_worktree_*: a thread's git worktree (upstream apps/server/src/mcp/toolkits/worktree and
// WorktreeMcpService.ts @962ed9cb). The handoff makes a worktree through vcs.createWorktree and
// points the calling thread at it with thread.metadata.update; the thread's next run works there.
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

import {
  OrchestratorMcpEnvironmentTarget,
  ThreadId,
  VcsListRefsInput,
  WorktreeMcpHandoffInput,
} from "@openseek-gui/contracts";
import { resolveProjectSettings } from "@openseek-gui/shared/projectSettings";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import type { McpCaller, McpToolDefinition } from "../server.ts";
import {
  actingThreadCaller,
  assertLocalEnvironment,
  call,
  dispatch,
  errorMessage,
  fail,
  newCommandId,
  readThread,
  requireProject,
  requireThreadCaller,
  type ThreadToolsDeps,
} from "./threadAccess.ts";

interface ListedRef {
  readonly name: string;
  readonly isRemote?: boolean;
  readonly current?: boolean;
  readonly worktreePath?: string | null;
}
interface ListedRefs {
  readonly isRepo: boolean;
  readonly refs: ReadonlyArray<ListedRef>;
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile("git", [...args], { cwd, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The project's `newWorktreesStartFromOrigin`, as Settings resolve it for the project. */
export function defaultStartFromOrigin(deps: ThreadToolsDeps, projectId: string): boolean {
  const settings = deps.settings?.();
  if (settings === undefined) return false;
  try {
    return resolveProjectSettings(settings as never, projectId as never).settings.newWorktreesStartFromOrigin === true;
  } catch {
    return false;
  }
}

/**
 * The remote commit to start from: the base's upstream, or `origin/<base>`, fetched now.
 * Null when the repository has no remote for it, as upstream's fetchWorktreeBaseCommit.
 */
async function fetchRemoteBase(cwd: string, baseRef: string): Promise<string | null> {
  const remotes = (await git(cwd, ["remote"])).stdout.split("\n").filter(Boolean);
  if (remotes.length === 0) return null;
  const upstream = await git(cwd, ["rev-parse", "--abbrev-ref", `${baseRef}@{upstream}`]);
  let remote = "origin";
  let branch = baseRef;
  if (upstream.code === 0 && upstream.stdout.includes("/")) {
    const name = upstream.stdout.trim();
    remote = name.slice(0, name.indexOf("/"));
    branch = name.slice(name.indexOf("/") + 1);
  } else {
    const prefixed = remotes.find((name) => baseRef.startsWith(`${name}/`));
    if (prefixed) {
      remote = prefixed;
      branch = baseRef.slice(prefixed.length + 1);
    } else if (!remotes.includes("origin")) {
      return null;
    }
  }
  const fetched = await git(cwd, ["fetch", "--quiet", remote, `${branch}:refs/remotes/${remote}/${branch}`]);
  if (fetched.code !== 0) throw new Error(fetched.stderr.trim() || `git fetch ${remote} ${branch} failed`);
  return `refs/remotes/${remote}/${branch}`;
}

export function worktreeTools(deps: ThreadToolsDeps): McpToolDefinition[] {
  // Serialize handoffs per thread to avoid creating two worktrees and orphaning one.
  const handoffThreadsInFlight = new Set<string>();

  const handoff = async (input: typeof WorktreeMcpHandoffInput.Type, mcpCaller: McpCaller) => {
    // Moves the calling thread itself: an outside client has none (upstream actsAsCaller).
    actingThreadCaller(deps, mcpCaller);
    const threadId = mcpCaller.threadId;
    if (handoffThreadsInFlight.has(threadId)) {
      return fail(`A worktree handoff is already in progress for thread '${threadId}'.`);
    }
    handoffThreadsInFlight.add(threadId);
    try {
      return await performHandoff(input, threadId);
    } finally {
      handoffThreadsInFlight.delete(threadId);
    }
  };

  const loadThread = (threadId: string) => {
    const doc = deps.store.threads.get(threadId);
    if (!doc || doc.deletedAt !== null) return fail(`Thread '${threadId}' was not found.`);
    return doc;
  };
  const alreadyInWorktree = (threadId: string, worktreePath: string) =>
    fail(`Thread '${threadId}' is already attached to worktree '${worktreePath}'.`);

  const performHandoff = async (input: typeof WorktreeMcpHandoffInput.Type, threadId: string) => {
    const doc = loadThread(threadId);
    if (doc.worktreePath !== null) return alreadyInWorktree(threadId, doc.worktreePath);
    if (doc.archivedAt !== null) {
      return fail(`Thread '${threadId}' is archived and cannot be handed off to a worktree.`);
    }
    const project = deps.store.projects.get(doc.projectId);
    if (!project || project.deletedAt !== null) {
      return fail(`Project '${doc.projectId}' was not found for thread '${threadId}'.`);
    }
    const projectCwd = project.workspaceRoot;
    const local = await call<ListedRefs>(deps, "vcs.listRefs", { cwd: projectCwd, refKind: "local", limit: 100_000 });
    if (!local.isRepo) return fail(`Project workspace '${projectCwd}' is not a git repository.`);
    const existing = local.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true);
    if (existing) {
      const checkoutPath = existing.worktreePath ?? null;
      return fail(
        `Branch '${input.branch}' already exists${checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`}. Choose a different branch name, or delete the existing branch${checkoutPath === null ? "" : " and its worktree"} first.`,
      );
    }
    let baseRef = input.baseRef as string | undefined;
    if (baseRef === undefined) {
      const current = local.refs.find((ref) => ref.current === true)?.name;
      if (current === undefined) {
        return fail(
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = current;
    }
    const startFromOrigin = input.startFromOrigin ?? defaultStartFromOrigin(deps, project.id);
    let baseRefName = baseRef;
    let startedFromOrigin = false;
    if (startFromOrigin) {
      let remoteBase: string | null;
      try {
        remoteBase = await fetchRemoteBase(projectCwd, baseRef);
      } catch (cause) {
        return fail(`Unable to fetch the remote base of '${baseRef}': ${errorMessage(cause)}`);
      }
      if (remoteBase !== null) {
        baseRefName = remoteBase;
        startedFromOrigin = true;
      }
    }

    let created: { worktree: { path: string; refName: string } };
    try {
      created = await deps.rpc("vcs.createWorktree", {
        cwd: projectCwd,
        refName: baseRef,
        newRefName: input.branch,
        baseRefName,
        path: null,
      });
    } catch (cause) {
      return fail(`Unable to create the worktree: ${errorMessage(cause)}`);
    }
    const worktreePath = created.worktree.path;
    const removeCreatedWorktree = async () => {
      await deps.rpc("vcs.removeWorktree", { cwd: projectCwd, path: worktreePath, force: true }).catch(() => {});
      await git(projectCwd, ["branch", "-D", created.worktree.refName]);
    };

    // A concurrent UI binding may have landed during git work; do not orphan a second worktree.
    const recheck = deps.store.threads.get(threadId);
    if (!recheck || recheck.deletedAt !== null || recheck.worktreePath !== null || recheck.archivedAt !== null) {
      await removeCreatedWorktree();
      if (recheck?.worktreePath) return alreadyInWorktree(threadId, recheck.worktreePath);
      return fail(
        `Thread '${threadId}' was archived while the worktree was being created; the handoff was rolled back.`,
      );
    }
    try {
      await deps.rpc("orchestration.dispatchCommand", {
        type: "thread.metadata.update",
        commandId: newCommandId(),
        threadId,
        branch: created.worktree.refName,
        worktreePath,
      });
    } catch (cause) {
      await removeCreatedWorktree();
      return fail(`Unable to re-point the thread at the worktree: ${errorMessage(cause)}`);
    }

    let continuation: Record<string, unknown> = { status: "skipped" };
    if (input.continuationPrompt !== undefined) {
      const messageId = `mcp:${crypto.randomUUID()}`;
      try {
        await dispatch(deps, {
          type: "message.dispatch",
          commandId: newCommandId(),
          threadId,
          messageId,
          text: input.continuationPrompt,
          attachments: [],
        });
        const run = deps.store.threads.get(threadId)?.runs.find((candidate) => candidate.userMessageId === messageId);
        continuation = { status: "scheduled", delivery: run?.status === "queued" ? "queued" : "started" };
      } catch (cause) {
        continuation = { status: "failed", detail: errorMessage(cause) };
      }
    }

    const setupScriptDefined = project.scripts.some((script) => script.runOnWorktreeCreate === true);
    const setupScript =
      input.runSetupScript === false
        ? { status: "skipped" }
        : setupScriptDefined
          ? { status: "failed", detail: "OpenSeek does not run project setup scripts for worktrees yet; run it yourself." }
          : { status: "no-script" };

    return {
      worktreePath,
      branch: created.worktree.refName,
      baseRef,
      startedFromOrigin,
      setupScript,
      continuation,
      note: `${
        continuation.status === "scheduled"
          ? "Handoff recorded. This turn keeps its current folder; the queued continuation prompt starts the next turn inside the worktree with the conversation preserved. End your turn now. The worktree is not removed automatically when the thread is deleted."
          : "Handoff recorded. This turn keeps its current folder; the conversation continues inside the worktree when the thread receives its next message. Pass continuationPrompt to resume automatically. The worktree is not removed automatically when the thread is deleted."
      }`,
    };
  };

  return [
    {
      name: "openseek_worktree_handoff",
      title: "Hand off thread to a git worktree",
      description:
        "Move THIS thread into a new git worktree on a new branch. Runs the setup script by default. A separate agent in a worktree: `openseek_thread_launch` with `workspaceStrategy`. Call last in your turn. The move ends the live session. `continuationPrompt` resumes work there next turn. Without it, the thread waits. The worktree stays after the thread is deleted. Fails if this thread has a worktree.",
      parameters: WorktreeMcpHandoffInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      capability: "worktree",
      handler: async (input: typeof WorktreeMcpHandoffInput.Type, caller) => ({
        structured: await handoff(input, caller),
      }),
    },
    {
      name: "openseek_worktree_status",
      title: "Get thread worktree status",
      description:
        "Report this thread's worktree: attached or not, path, branch, project root, and the `startFromOrigin` default. Check before `openseek_worktree_handoff`.",
      // No fields: Tool.EmptyParams serializes to a top-level `type: "object"` JSON Schema.
      parameters: Tool.EmptyParams,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      capability: "worktree",
      handler: async (_input: unknown, caller) => {
        const { caller: doc } = requireThreadCaller(deps, caller);
        const project = deps.store.projects.get(doc.projectId);
        if (!project || project.deletedAt !== null) {
          return fail(`Project '${doc.projectId}' was not found for thread '${doc.id}'.`);
        }
        return {
          structured: {
            attached: doc.worktreePath !== null,
            worktreePath: doc.worktreePath,
            branch: doc.branch,
            projectWorkspaceRoot: project.workspaceRoot,
            defaultStartFromOrigin: defaultStartFromOrigin(deps, project.id),
          },
        };
      },
    },
    {
      name: "openseek_worktree_list",
      title: "openseek_worktree_list",
      description:
        "List branch refs and checkout paths for a thread's workspace. Omit `threadId` for this thread. Detached worktrees with no branch are left out.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        query: VcsListRefsInput.fields.query,
        cursor: VcsListRefsInput.fields.cursor,
        limit: VcsListRefsInput.fields.limit,
        refKind: VcsListRefsInput.fields.refKind,
        includeMatchingRemoteRefs: VcsListRefsInput.fields.includeMatchingRemoteRefs,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
      capability: "worktree",
      handler: async (
        input: {
          environmentId?: string;
          threadId?: string;
          query?: string;
          cursor?: number;
          limit?: number;
          refKind?: string;
          includeMatchingRemoteRefs?: boolean;
        },
        caller,
      ) => {
        assertLocalEnvironment(deps, input.environmentId);
        const { environmentId: _environmentId, threadId, ...refs } = input;
        const doc = readThread(deps, caller, threadId);
        const project = requireProject(deps, doc.projectId);
        // Storage cleanup removes a worktree but keeps its path on the thread.
        const cwd = doc.worktreePath !== null && existsSync(doc.worktreePath) ? real(doc.worktreePath) : project.workspaceRoot;
        return { structured: await call<Record<string, unknown>>(deps, "vcs.listRefs", { ...refs, cwd }) };
      },
    },
  ];
}
