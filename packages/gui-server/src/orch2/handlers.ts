// RPC handlers over the OrchStore: the shell and thread subscriptions, command dispatch,
// thread reads, and project mutations.
import type { PromptSuggestions } from "./promptSuggestions.ts";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  OrchestrationDispatchCommandError,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetTurnDiffError,
  OrchestrationV2SearchThreadError,
  OrchestrationV2ThreadLaunchError,
  ProjectMutationError,
  WorkspaceFoldersError,
} from "@openseek-gui/contracts";

import type { PlainHandlers } from "../rpc/server.ts";
import type { Checkpointer } from "./checkpoints.ts";
import { ProjectCloneTracker } from "./projectClones.ts";
import { renameWorktreeBranch, WorktreeSetupTracker } from "./worktrees.ts";
import { threadWorkspace } from "./threadWorkspace.ts";
import { searchThread, type SearchThreadInput } from "./threadFind.ts";
import { searchThreads, type SearchThreadsInput } from "./threadSearch.ts";
import { normalizeWorkspaceRoot, WorkspaceRootError } from "./workspaceRoot.ts";
import { listProjectFolders, scaffoldNamedProject, scanFolders } from "./projectFolders.ts";
import type { Dispatcher } from "./dispatcher.ts";
import {
  type Json,
  type OrchStore,
  type ProjectDoc,
  projectRecord,
  threadShell,
  threadSnapshot,
} from "./store.ts";

/** An async iterable fed by push; ends when the consumer's signal aborts. */
export function pushStream<A>(
  signal: AbortSignal,
  start: (push: (item: A) => void) => () => void,
): AsyncIterable<A> {
  return {
    async *[Symbol.asyncIterator]() {
      const buffer: A[] = [];
      let wake: (() => void) | null = null;
      const stop = start((item) => {
        buffer.push(item);
        wake?.();
      });
      const onAbort = () => wake?.();
      signal.addEventListener("abort", onAbort);
      try {
        while (!signal.aborted) {
          if (buffer.length === 0) {
            await new Promise<void>((resolve) => (wake = resolve));
            wake = null;
            continue;
          }
          yield buffer.shift()!;
        }
      } finally {
        stop();
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

const now = () => new Date().toISOString();

export interface Orch2Options {
  /** Where `projects.ensureScratch` keeps its folder. */
  readonly scratchRoot?: string;
  /** Where projects.createNew makes new project folders. */
  readonly projectsRoot?: string;
  /** Reads turn diffs; the dispatcher's own checkpointer. */
  readonly checkpointer?: Checkpointer;
  /** Where new thread worktrees go. */
  readonly worktreesRoot?: string;
  /** Names a temporary worktree branch from the first message; null keeps the temporary name. */
  readonly branchName?: (cwd: string, message: string) => Promise<string | null>;
  /** Predicted next prompts; unset streams null. */
  readonly promptSuggestions?: PromptSuggestions;
}

export function orch2Handlers(
  store: OrchStore,
  dispatcher: Dispatcher,
  options: Orch2Options = {},
): PlainHandlers {
  const scratchRoot = options.scratchRoot ?? join(homedir(), ".openseek", "scratch");

  const createProject = (id: string, title: string, workspaceRoot: string, extra: Json = {}) => {
    const at = now();
    const project: ProjectDoc = {
      id,
      title,
      workspaceRoot,
      defaultModelSelection: (extra.defaultModelSelection as Json | null | undefined) ?? null,
      scripts: (extra.scripts as Json[] | undefined) ?? [],
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    };
    store.projects.set(id, project);
    store.commitProject(project);
    return project;
  };

  const ensureScratch = () => {
    const existing = [...store.projects.values()].find(
      (p) => p.deletedAt === null && p.workspaceRoot === scratchRoot,
    );
    if (existing) return { projectId: existing.id };
    mkdirSync(scratchRoot, { recursive: true });
    return { projectId: createProject(`project-scratch-${Date.now()}`, "Scratch", scratchRoot).id };
  };
  const workspace = threadWorkspace({ store, scratchRoot, ensureScratch, createProject });

  const clones = new ProjectCloneTracker((id, title, root) => {
    createProject(id, title, root);
  });
  const worktrees = new WorktreeSetupTracker(
    options.worktreesRoot ?? join(homedir(), ".openseek", "worktrees"),
  );

  // The temporary openseek/<hex> branch gets a name from the first message, in the background.
  const renameTemporaryBranch = async (
    threadId: string,
    worktree: { worktreePath: string; branch: string },
    text: string,
  ) => {
    const suggestion = await options.branchName!(worktree.worktreePath, text).catch(() => null);
    if (!suggestion) return;
    const renamed = await renameWorktreeBranch(worktree.worktreePath, worktree.branch, suggestion);
    if (!renamed) return;
    await dispatcher
      .dispatch({
        type: "thread.metadata.update",
        commandId: `${threadId}:branch-name`,
        threadId,
        branch: renamed,
      } as never)
      .catch(() => {});
  };

  const turnDiff = async (
    input: { threadId: string; fromTurnCount: number; toTurnCount: number; ignoreWhitespace?: boolean },
    error: (message: string) => Error,
  ) => {
    const thread = store.threads.get(input.threadId);
    if (!thread) throw error(`Thread ${input.threadId} not found.`);
    const cwd = thread.worktreePath ?? store.projects.get(thread.projectId)?.workspaceRoot;
    const from = dispatcher.checkpointRef(thread, input.fromTurnCount);
    const to = dispatcher.checkpointRef(thread, input.toTurnCount);
    const base = { threadId: input.threadId, fromTurnCount: input.fromTurnCount, toTurnCount: input.toTurnCount };
    if (!options.checkpointer || !cwd || from === null || to === null) return { ...base, diff: "" };
    return { ...base, diff: await options.checkpointer.diff(cwd, from, to, input.ignoreWhitespace) };
  };

  const findInThread = (payload: SearchThreadInput) => {
    try {
      return searchThread(store, payload);
    } catch (cause) {
      throw new OrchestrationV2SearchThreadError({ cause });
    }
  };

  return {
    "orchestration.subscribeShell": (_payload, { signal }) =>
      pushStream<Json>(signal, (push) => {
        push(store.shellSnapshot());
        push({ kind: "synchronized" });
        return store.onShell(push);
      }),

    "orchestration.subscribeThread": (payload: { threadId: string }, { signal }) =>
      pushStream<Json>(signal, (push) => {
        const thread = store.threads.get(payload.threadId);
        // An unknown thread stays silent, as upstream's does until it exists.
        if (thread) {
          push(threadSnapshot(thread, store.sequence));
          push({ kind: "synchronized" });
        }
        return store.onThread(payload.threadId, push);
      }),

    subscribeWorktreeSetup: (payload: { threadId: string }, { signal }) =>
      pushStream<Json | null>(signal, (push) => {
        push(worktrees.get(payload.threadId) as Json | null);
        return worktrees.subscribe(payload.threadId, (snapshot) => push(snapshot as unknown as Json));
      }),
    // Every worktree is a single checkout; multi-repository task folders and t3.json layouts
    // are not modelled yet.
    "workspace.taskFolder": async () => ({ taskFolder: null }),
    "workspace.layoutCommands": async () => ({ commands: [] }),
    "worktreeSetup.cancel": async (payload: { threadId: string }) => ({
      cancelled: worktrees.cancel(payload.threadId),
    }),

    "orchestration.dispatchCommand": (command: Json) =>
      dispatcher.dispatch(command as never),

    // A launch is a thread.create in the project's current checkout; worktree strategies
    // land with the vcs cards.
    "orchestration.launchThread": async (input: Json) => {
      const threadId = typeof input.threadId === "string" ? input.threadId : crypto.randomUUID();
      const existing = store.threads.get(threadId);
      if (existing && existing.deletedAt === null && input.reuseExistingThread === true) {
        return {
          threadId,
          projection: threadSnapshot(existing, store.sequence).projection,
          resumed: true,
        };
      }
      const initial = input.initialMessage as Json | undefined;
      const strategy = (input.workspaceStrategy ?? {}) as Json;
      const launchError = (message: string) =>
        new OrchestrationV2ThreadLaunchError({
          commandId: input.commandId as never,
          projectId: input.projectId as never,
          message,
        });
      let worktree: { worktreePath: string; branch: string } | null = null;
      if (strategy.type === "worktree") {
        const project = store.projects.get(input.projectId as string);
        if (!project || project.deletedAt !== null) throw launchError("That project no longer exists.");
        try {
          worktree = await worktrees.create({
            threadId,
            workspaceRoot: project.workspaceRoot,
            baseRef: strategy.baseRef as string,
            ...(typeof strategy.branch === "string" ? { branch: strategy.branch } : {}),
            startFromOrigin: strategy.startFromOrigin === true,
          });
        } catch (error) {
          throw launchError(`Could not create the worktree: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const created = await dispatcher.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId,
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        branch: worktree?.branch ?? strategy.branch ?? null,
        worktreePath:
          worktree?.worktreePath ??
          (strategy.type === "existing_worktree"
            ? strategy.worktreePath
            : workspace.scratchFolder(String(input.projectId), threadId, String(input.title ?? ""))),
        createdBy: "user",
        creationSource: input.creationSource ?? "web",
        // Only the MCP toolkit sets this, for a thread a linked client launches.
        ...(input.linkOrigin ? { linkOrigin: input.linkOrigin } : {}),
        ...(initial
          ? {
              initialMessage: {
                messageId: initial.messageId ?? crypto.randomUUID(),
                text: initial.text,
                attachments: initial.attachments ?? [],
                ...(initial.context === undefined ? {} : { context: initial.context }),
              },
            }
          : {}),
      } as never).catch((error: unknown) => {
        if (worktree) worktrees.failAgent(threadId, error instanceof Error ? error.message : String(error));
        throw error;
      });
      const { sequence } = created;
      if (worktree) {
        worktrees.finish(threadId);
        const text = typeof initial?.text === "string" ? initial.text : "";
        if (options.branchName && text.trim() && strategy.branch === undefined) {
          void renameTemporaryBranch(threadId, worktree, text);
        }
      }
      const thread = store.threads.get(threadId)!;
      return {
        threadId,
        projection: threadSnapshot(thread, store.sequence).projection,
        resumed: false,
        sequence,
      };
    },

    "orchestration.getTurnDiff": async (input: {
      threadId: string;
      fromTurnCount: number;
      toTurnCount: number;
      ignoreWhitespace?: boolean;
    }) => turnDiff(input, (message) => new OrchestrationGetTurnDiffError({ message })),

    "orchestration.getFullThreadDiff": async (input: {
      threadId: string;
      toTurnCount: number;
      ignoreWhitespace?: boolean;
    }) =>
      turnDiff({ ...input, fromTurnCount: 0 }, (message) => new OrchestrationGetFullThreadDiffError({ message })),

    "orchestration.getThreadTitles": async (input: { threadIds: string[] }) =>
      Object.fromEntries(
        input.threadIds.flatMap((id) => {
          const thread = store.threads.get(id);
          return thread && thread.deletedAt === null ? [[id, thread.title]] : [];
        }),
      ),

    "orchestration.getThreadLinkMetadata": async (input: { threadIds: string[] }) =>
      Object.fromEntries(
        input.threadIds.flatMap((id) => {
          const thread = store.threads.get(id);
          return thread && thread.deletedAt === null
            ? [[id, { title: thread.title, projectId: thread.projectId }]]
            : [];
        }),
      ),

    "orchestration.getWorktreeThreadIds": async (input: { worktreePath: string }) => ({
      threadIds: [...store.threads.values()]
        .filter((t) => t.deletedAt === null && t.worktreePath === input.worktreePath)
        .map((t) => t.id),
    }),

    "orchestration.getTurnItem": async (input: { threadId: string; itemId: string }) => ({
      item: store.threads.get(input.threadId)?.items.find((item) => item.id === input.itemId) ?? null,
    }),

    "orchestration.forceStopThread": async (input: { threadId: string }) => {
      await dispatcher.dispatch({
        type: "thread.stop",
        commandId: crypto.randomUUID(),
        threadId: input.threadId,
      } as never);
      return { outcome: "killed", sharedWithThreadIds: [] };
    },

    // Older settled threads all stay in the shell here, so `olderSettledBefore` adds no rows.
    "orchestration.searchThreads": async (payload: SearchThreadsInput) => searchThreads(store, payload),
    "orchestration.searchThread": async (payload: SearchThreadInput) => findInThread(payload),
    "orchestration.subscribeCommandOutput": (payload: { threadId: string; itemId: string }, { signal }) =>
      dispatcher.commandOutput.subscribe(payload, signal),
    // One final frame: Find counts in-memory items fast enough to skip the progressive first match.
    "orchestration.searchThreadStream": async function* (payload: SearchThreadInput) {
      yield findInThread(payload);
    },

    // The shell carries every settled thread, so nothing is older than it.
    "orchestration.getOlderSettledThreads": async () => ({
      snapshotSequence: store.sequence,
      threads: [],
      counts: [],
    }),
    // The thread's predicted next prompt (null when none); the stream stays open like upstream's.
    "orchestration.subscribePromptSuggestion": (payload: { threadId: string }, { signal }) =>
      pushStream<Json | null>(signal, (push) => {
        const suggestions = options.promptSuggestions;
        if (!suggestions) {
          push(null);
          return () => {};
        }
        let last: string | undefined;
        return suggestions.subscribe(payload.threadId, (suggestion) => {
          const key = JSON.stringify(suggestion);
          if (key === last) return;
          last = key;
          push(suggestion as Json | null);
        });
      }),

    "orchestration.getArchivedShellSnapshot": async () => {
      const { snapshot } = store.shellSnapshot() as { snapshot: Json };
      return {
        schemaVersion: snapshot.schemaVersion,
        snapshotSequence: snapshot.snapshotSequence,
        projects: snapshot.projects,
        threads: snapshot.archivedThreads,
      };
    },

    "orchestration.getThreadFamily": async (payload: { threadId: string }) => {
      const thread = store.threads.get(payload.threadId);
      return {
        snapshotSequence: store.sequence,
        threads: thread && thread.deletedAt === null ? [threadShell(thread)] : [],
      };
    },

    "orchestration.getThreadProjection": async (payload: { threadId: string }) => {
      const thread = store.threads.get(payload.threadId);
      if (!thread) throw new Error(`thread ${payload.threadId} not found`);
      return threadSnapshot(thread, store.sequence).projection;
    },

    "projects.mutate": async (mutation: Json) => {
      const commandId = String(mutation.commandId);
      const fail = (message: string): never => {
        throw new ProjectMutationError({ commandId: commandId as never, message });
      };
      const id = String(mutation.projectId);
      const workspaceRootOf = (value: unknown) => {
        try {
          return normalizeWorkspaceRoot(String(value));
        } catch (cause) {
          return fail(cause instanceof WorkspaceRootError ? cause.message : String(cause));
        }
      };
      switch (mutation.type) {
        case "project.create": {
          if (store.projects.get(id)?.deletedAt === null) return fail(`Project ${id} already exists.`);
          const root = workspaceRootOf(mutation.workspaceRoot);
          if (mutation.createWorkspaceRootIfMissing === true) mkdirSync(root, { recursive: true });
          return projectRecord(createProject(id, String(mutation.title), root, mutation));
        }
        case "project.update": {
          const project = store.projects.get(id);
          if (!project || project.deletedAt !== null) return fail(`Project ${id} not found.`);
          if (typeof mutation.title === "string") project.title = mutation.title;
          if (typeof mutation.workspaceRoot === "string") project.workspaceRoot = workspaceRootOf(mutation.workspaceRoot);
          if ("defaultModelSelection" in mutation) {
            project.defaultModelSelection = (mutation.defaultModelSelection as Json | null) ?? null;
          }
          if (Array.isArray(mutation.scripts)) project.scripts = mutation.scripts as Json[];
          if (typeof mutation.pinned === "boolean") project.pinnedAt = mutation.pinned ? now() : null;
          if (typeof mutation.archived === "boolean") {
            project.archivedAt = mutation.archived ? now() : null;
          }
          project.updatedAt = now();
          store.commitProject(project);
          return projectRecord(project);
        }
        case "project.delete": {
          const project = store.projects.get(id);
          if (!project || project.deletedAt !== null) return fail(`Project ${id} not found.`);
          const live = [...store.threads.values()].filter(
            (t) => t.projectId === id && t.deletedAt === null,
          );
          if (live.length > 0 && mutation.force !== true) {
            return fail("Project still has threads.");
          }
          for (const thread of live) {
            await dispatcher.dispatch({
              type: "thread.delete",
              commandId: `${commandId}:${thread.id}`,
              threadId: thread.id,
            });
          }
          project.deletedAt = now();
          project.updatedAt = project.deletedAt;
          store.commitProject(project);
          return projectRecord(project);
        }
        default:
          return fail(`${String(mutation.type)} is not supported.`);
      }
    },

    "projects.createNew": async (input: { name: string }) => {
      const root = options.projectsRoot ?? join(homedir(), ".openseek", "projects");
      try {
        const created = await scaffoldNamedProject(root, input.name.trim());
        const project = createProject(crypto.randomUUID(), input.name.trim(), created.workspaceRoot);
        return {
          projectId: project.id,
          workspaceRoot: created.workspaceRoot,
          ...(created.commitError ? { commitError: created.commitError } : {}),
        };
      } catch (cause) {
        throw new OrchestrationDispatchCommandError({ message: (cause as Error).message ?? String(cause) });
      }
    },

    "workspace.listFolders": async (input: { projectId: string }) => {
      const project = store.projects.get(input.projectId);
      if (!project || project.deletedAt !== null) {
        throw new WorkspaceFoldersError({ operation: "list", detail: `Project ${input.projectId} not found.` });
      }
      return listProjectFolders(project.workspaceRoot);
    },

    "workspace.scanFolders": async (input: { workspaceRoot: string }) => scanFolders(input.workspaceRoot),

    "projectClone.start": async (input: never) => {
      try {
        return clones.start(input);
      } catch (cause) {
        if ((cause as { _tag?: string })._tag) throw cause;
        throw new OrchestrationDispatchCommandError({ message: (cause as Error).message ?? String(cause) });
      }
    },
    "projectClone.cancel": async (input: { projectId: string }) => ({ applied: clones.cancel(input.projectId) }),
    "projectClone.retry": async (input: { projectId: string }) => ({ applied: clones.retry(input.projectId) }),
    subscribeProjectClones: (_payload: unknown, { signal }: { signal: AbortSignal }) =>
      pushStream<unknown>(signal, (push) => {
        push(clones.list());
        return clones.subscribe((list) => push(list));
      }),

    "projects.ensureScratch": async () => ensureScratch(),
    "threads.moveWorkspace": workspace["threads.moveWorkspace"],
    "projects.createFromThread": workspace["projects.createFromThread"],
  } as PlainHandlers;
}
