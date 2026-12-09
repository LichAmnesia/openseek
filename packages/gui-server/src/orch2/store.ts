// Orchestration state in the upstream OrchestrationV2 wire shape: projects, thread shells,
// and each thread's projection (runs + turn items). One writer (the dispatcher) mutates it;
// every change bumps one global sequence and notifies shell and thread subscribers.
//
// Plain TS, no Effect. Values are JSON wire values (ISO strings), exactly what the RPC edge
// validates against the contracts.
import type { ThreadGoal } from "./goals.ts";
import { Database } from "bun:sqlite";

import { linkFields } from "./threadLinks.ts";
import { organizationShell, type ThreadOrganization } from "./threadOrganization.ts";

export type Json = Record<string, unknown>;

export interface ProjectDoc {
  readonly id: string;
  title: string;
  workspaceRoot: string;
  defaultModelSelection: Json | null;
  scripts: Json[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  pinnedAt?: string | null;
  archivedAt?: string | null;
}

export interface RunDoc {
  readonly id: string;
  readonly threadId: string;
  ordinal: number;
  providerInstanceId: string;
  modelSelection: Json;
  readonly userMessageId: string;
  status: string;
  /** A queued run's place in line (1 = next); unset means its ordinal decides. */
  queuePosition?: number | null;
  /** A stopped thread holds its queue until the user resumes it. */
  queueHeld?: boolean;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** Not on the wire: why the run failed. */
  error?: string;
  /** Not on the wire: the tokens the run's model calls used, for the Usage page. */
  usage?: RunUsage;
}

/** Token counts of one run, as the provider reported them. */
export interface RunUsage {
  readonly model: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface ThreadDoc extends ThreadOrganization {
  readonly id: string;
  projectId: string;
  title: string;
  providerInstanceId: string;
  modelSelection: Json;
  runtimeMode: string;
  interactionMode: string;
  branch: string | null;
  worktreePath: string | null;
  /** The thread's own MCP server / skill switches (upstream ThreadToolOverrides). */
  toolOverrides?: Json;
  createdBy: string;
  creationSource: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  lastVisitedAt: string | null;
  runs: RunDoc[];
  items: Json[];
  /** The `/goal` the agent works toward (orch2/goals.ts). */
  goal?: ThreadGoal | null;
  /** The runner's conversation state (never on the wire). */
  wire?: unknown;
  checkpointScopes?: Json[];
  checkpoints?: Json[];
  /** Permission requests the agent asked the user (upstream runtime requests). */
  runtimeRequests?: Json[];
  /** A title generation in flight, and how the last one ended. */
  titleRegeneration?: { readonly requestId: string; readonly startedAt: string } | null;
  lastTitleRegeneration?: Json | null;
  /** The user named the thread: generated titles no longer replace it. */
  titleRenamed?: boolean;
  /** Where a fork or side chat came from (upstream lineage); unset for a thread of its own. */
  /** Notes MCP apps left for the model, by the app's item id (mcpApps.updateModelContext). */
  mcpAppContext?: Record<string, { server: string; tool: string; text: string; updatedAt: string }>;
  lineage?: { parentThreadId: string; relationshipToParent: "fork" | "subagent"; rootThreadId: string; sideChat?: boolean };
  /** Tasks this thread delegated (upstream OrchestrationV2Subagent; orch2/subagents.ts). */
  subagents?: Json[];
  forkedFrom?: Json | null;
  /** The linked environment whose MCP client started this work (upstream OrchestrationV2LinkOrigin). */
  linkOrigin?: Json;
  /** A fork's copy of its source's conversation up to the fork point, shown before its own. */
  inheritedItems?: Json[];
  /** A fork's conversation merged back, handed to this thread's next turn (threadRewind.ts). */
  pendingMergeBack?: { sourceThreadId: string; sourceRunId: string; context: string };
  /** Linked pull requests and issues (orch2/threadLinks.ts). */
  pullRequests?: Json[];
  issues?: Json[];
  linkedPullRequest?: Json | null;
  branchPullRequest?: Json | null;
}

export type ShellItem = Json;
export type ThreadItem = Json;

const ACTIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);
export const isActiveRunStatus = (status: string) => ACTIVE_RUN.has(status);

export class OrchStore {
  readonly projects = new Map<string, ProjectDoc>();
  readonly threads = new Map<string, ThreadDoc>();
  sequence = 0;
  private readonly shellListeners = new Set<(item: ShellItem) => void>();
  private readonly threadListeners = new Map<string, Set<(item: ThreadItem) => void>>();
  private db: Database | null;

  constructor(dbPath?: string) {
    this.db = dbPath === undefined ? null : new Database(dbPath, { create: true });
    if (this.db) {
      this.db.run(
        "CREATE TABLE IF NOT EXISTS orch2_docs (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id))",
      );
      this.db.run("CREATE TABLE IF NOT EXISTS orch2_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (const row of this.db.query("SELECT kind, json FROM orch2_docs").all() as Array<{
        kind: string;
        json: string;
      }>) {
        const doc = JSON.parse(row.json);
        if (row.kind === "project") this.projects.set(doc.id, doc);
        else this.threads.set(doc.id, doc);
      }
      const seq = this.db.query("SELECT value FROM orch2_meta WHERE key = 'sequence'").get() as
        | { value: string }
        | null;
      this.sequence = seq ? Number(seq.value) : 0;
      // A run cannot survive a restart: whatever was in flight is interrupted.
      const now = new Date().toISOString();
      for (const thread of this.threads.values()) {
        let changed = false;
        if (thread.titleRegeneration) {
          thread.titleRegeneration = null;
          changed = true;
        }
        for (const run of thread.runs) {
          // A queued message keeps its place, held until the user resumes the queue.
          if (run.status === "queued") {
            if (run.queueHeld !== true) {
              run.queueHeld = true;
              changed = true;
            }
          } else if (isActiveRunStatus(run.status)) {
            run.status = "interrupted";
            run.completedAt = now;
            changed = true;
          }
        }
        for (const item of thread.items) {
          if (item.status === "running" || item.status === "pending") {
            item.status = "interrupted";
            if ("streaming" in item) item.streaming = false;
            changed = true;
          }
        }
        if (changed) this.persistThread(thread);
      }
    }
  }

  /** Closes the database; a run still finishing afterwards changes memory only. */
  close(): void {
    this.db?.close();
    this.db = null;
  }

  nextSequence(): number {
    this.sequence += 1;
    this.db?.run("INSERT OR REPLACE INTO orch2_meta (key, value) VALUES ('sequence', ?)", [
      String(this.sequence),
    ]);
    return this.sequence;
  }

  persistProject(project: ProjectDoc): void {
    this.db?.run("INSERT OR REPLACE INTO orch2_docs (kind, id, json) VALUES ('project', ?, ?)", [
      project.id,
      JSON.stringify(project),
    ]);
  }

  persistThread(thread: ThreadDoc): void {
    this.db?.run("INSERT OR REPLACE INTO orch2_docs (kind, id, json) VALUES ('thread', ?, ?)", [
      thread.id,
      JSON.stringify(thread),
    ]);
  }

  // ---- subscriptions

  onShell(listener: (item: ShellItem) => void): () => void {
    this.shellListeners.add(listener);
    return () => this.shellListeners.delete(listener);
  }

  onThread(threadId: string, listener: (item: ThreadItem) => void): () => void {
    let set = this.threadListeners.get(threadId);
    if (!set) {
      set = new Set();
      this.threadListeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.threadListeners.delete(threadId);
    };
  }

  emitShell(item: ShellItem): void {
    for (const listener of [...this.shellListeners]) listener(item);
  }

  emitThread(threadId: string, item: ThreadItem): void {
    for (const listener of [...(this.threadListeners.get(threadId) ?? [])]) listener(item);
  }

  /** Persist a project and tell shell subscribers. */
  commitProject(project: ProjectDoc): number {
    this.persistProject(project);
    const sequence = this.nextSequence();
    if (project.deletedAt !== null) {
      this.emitShell({ kind: "project.removed", sequence, projectId: project.id });
    } else {
      this.emitShell({ kind: "project.updated", sequence, project: projectShell(project) });
    }
    return sequence;
  }

  /**
   * Persist a thread and publish it: the shell gets the new thread shell, the thread's own
   * subscribers a fresh snapshot (the client replaces its projection on a snapshot).
   */
  commitThread(thread: ThreadDoc): number {
    this.persistThread(thread);
    const sequence = this.nextSequence();
    const location = thread.archivedAt === null ? "active" : "archive";
    if (thread.deletedAt !== null) {
      this.emitShell({ kind: "thread.removed", sequence, location, threadId: thread.id });
    } else {
      this.emitShell({ kind: "thread.updated", sequence, location, thread: threadShell(thread) });
    }
    this.emitThread(thread.id, threadSnapshot(thread, sequence));
    return sequence;
  }

  /** A streamed chunk of a turn item's text; not persisted until the item settles. */
  emitTextDelta(threadId: string, itemId: string, offset: number, chunk: string): void {
    const sequence = this.nextSequence();
    this.emitThread(threadId, {
      kind: "text-delta",
      sequence,
      target: "turn-item",
      id: itemId,
      offset,
      chunk,
      occurredAt: new Date().toISOString(),
    });
  }

  shellSnapshot(): ShellItem {
    const visible = [...this.threads.values()].filter((t) => t.deletedAt === null);
    return {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: this.sequence,
        projects: [...this.projects.values()].filter((p) => p.deletedAt === null).map(projectShell),
        threads: visible.filter((t) => t.archivedAt === null).map(threadShell),
        archivedThreads: visible.filter((t) => t.archivedAt !== null).map(threadShell),
      },
    };
  }
}

// ---- wire builders

export function projectShell(project: ProjectDoc): Json {
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: project.defaultModelSelection,
    scripts: project.scripts,
    pinnedAt: project.pinnedAt ?? null,
    archivedAt: project.archivedAt ?? null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

/** The wire `Project` (projects.mutate result). */
export function projectRecord(project: ProjectDoc): Json {
  return { ...projectShell(project), deletedAt: project.deletedAt };
}

const latestVisibleMessage = (thread: ThreadDoc): Json | null => {
  const hidden = new Set(
    thread.runs.filter((run) => run.status === "rolled_back" || run.status === "queued").map((run) => run.id),
  );
  for (let i = thread.items.length - 1; i >= 0; i -= 1) {
    const item = thread.items[i]!;
    if (hidden.has(String(item.runId))) continue;
    if (item.type === "assistant_message" || item.type === "user_message") {
      const text = String(item.text ?? "");
      if (text.trim() === "") continue;
      return {
        id: item.messageId,
        role: item.type === "user_message" ? "user" : "assistant",
        text: text.slice(0, 280),
        updatedAt: item.updatedAt ?? thread.updatedAt,
      };
    }
  }
  return null;
};

export function threadShell(thread: ThreadDoc): Json {
  // A held queue waits for the user: it is neither the thread's activity nor its latest work.
  const unheld = thread.runs.filter(
    (run) => run.status !== "rolled_back" && !(run.status === "queued" && run.queueHeld === true),
  );
  const latest = unheld.at(-1) ?? null;
  const active = unheld.find((run) => isActiveRunStatus(run.status)) ?? null;
  const lastUser = [...thread.items].reverse().find((item) => item.type === "user_message");
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    activeProviderThreadId: thread.runs.some((run) => run.startedAt !== null) ? `${thread.id}-conversation` : null,
    lineage: thread.lineage ?? { rootThreadId: thread.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: thread.forkedFrom ?? null,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    latestRunId: latest?.id ?? null,
    latestRunRequestedAt: latest?.requestedAt ?? null,
    latestRunStartedAt: latest?.startedAt ?? null,
    latestRunCompletedAt: latest?.completedAt ?? null,
    activeRunId: active?.id ?? null,
    activityRunStartedAt: active?.startedAt ?? null,
    activityRunStatus:
      active && ["preparing", "starting", "running", "waiting"].includes(active.status)
        ? active.status
        : null,
    status: active?.status ?? latest?.status ?? "idle",
    lastError: latest?.status === "failed" ? (latest.error ?? null) : null,
    goal: thread.goal ?? null,
    pendingRuntimeRequest: (() => {
      const pending = (thread.runtimeRequests ?? []).find((request) => request.status === "pending");
      return pending ? { id: pending.id, kind: pending.kind, createdAt: pending.createdAt, blocking: true } : null;
    })(),
    latestVisibleMessage: latestVisibleMessage(thread),
    latestUserMessageAt: (lastUser?.startedAt as string | undefined) ?? null,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt,
    ...organizationShell(thread),
    ...linkFields(thread),
    ...(thread.linkOrigin ? { linkOrigin: thread.linkOrigin } : {}),
    ...(thread.toolOverrides ? { toolOverrides: thread.toolOverrides } : {}),
    titleRegeneration: thread.titleRegeneration ?? null,
    lastTitleRegeneration: thread.lastTitleRegeneration ?? null,
    pinnedAt: thread.pinnedAt,
    lastVisitedAt: thread.lastVisitedAt,
    deletedAt: thread.deletedAt,
  };
}

const TURN_STATUS: Record<string, string> = {
  preparing: "pending",
  starting: "pending",
  running: "running",
  waiting: "running",
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  rolled_back: "cancelled",
  cancelled: "cancelled",
};

/**
 * The thread's conversation with its agent as upstream records it: one provider thread, and an
 * attempt and provider turn per run that started. Clients read these to offer a rewind.
 */
function threadConversation(thread: ThreadDoc) {
  const started = thread.runs.filter((run) => run.startedAt !== null);
  if (started.length === 0) return { providerThreadId: null, providerThreads: [], attempts: [], providerTurns: [] };
  const providerThreadId = `${thread.id}-conversation`;
  const instanceId = String(thread.modelSelection.instanceId);
  const nodeId = `${thread.id}-root`;
  // A rewind leaves the conversation at the last run it kept (null when it went back to the start).
  const ordinals = started.filter((run) => run.status !== "rolled_back").map((run) => run.ordinal);
  return {
    providerThreadId,
    providerThreads: [
      {
        id: providerThreadId,
        driver: instanceId,
        providerInstanceId: instanceId,
        providerSessionId: `${thread.id}-session`,
        appThreadId: thread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: ordinals.length > 0 ? Math.min(...ordinals) : null,
        lastRunOrdinal: ordinals.length > 0 ? Math.max(...ordinals) : null,
        handoffIds: [],
        forkedFrom: null,
        goal: thread.goal ?? null,
        createdAt: started[0]?.startedAt ?? thread.createdAt,
        updatedAt: thread.updatedAt,
      },
    ],
    attempts: started.map((run) => ({
      id: `${run.id}-attempt`,
      runId: run.id,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId,
      providerTurnId: `${run.id}-turn`,
      reason: "initial",
      status: run.status === "rolled_back" ? "cancelled" : (TURN_STATUS[run.status] ?? "pending"),
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    })),
    providerTurns: started.map((run, index) => ({
      id: `${run.id}-turn`,
      providerThreadId,
      nodeId,
      runAttemptId: `${run.id}-attempt`,
      nativeTurnRef: null,
      ordinal: index + 1,
      status: TURN_STATUS[run.status] ?? "pending",
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    })),
  };
}

export function threadProjection(thread: ThreadDoc): Json {
  const shell = threadShell(thread);
  const conversation = threadConversation(thread);
  // A queued message waits in the queue tray, not the timeline: its turn starts with its run.
  const queuedRunIds = new Set(thread.runs.filter((run) => run.status === "queued").map((run) => run.id));
  // A rewound run no longer happened: its items leave the conversation.
  const rolledBack = new Set(thread.runs.filter((run) => run.status === "rolled_back").map((run) => run.id));
  const turnItems = thread.items.filter(
    (item) =>
      !rolledBack.has(String(item.runId)) &&
      !(item.type === "user_message" && queuedRunIds.has(String(item.runId))),
  );
  return {
    thread: {
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      activeProviderThreadId: conversation.providerThreadId,
      lineage: shell.lineage,
      forkedFrom: shell.forkedFrom,
      createdBy: thread.createdBy,
      creationSource: thread.creationSource,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      archivedAt: thread.archivedAt,
      ...organizationShell(thread),
      ...linkFields(thread),
    ...linkFields(thread),
      ...(thread.linkOrigin ? { linkOrigin: thread.linkOrigin } : {}),
      ...(thread.toolOverrides ? { toolOverrides: thread.toolOverrides } : {}),
      titleRegeneration: thread.titleRegeneration ?? null,
      lastTitleRegeneration: thread.lastTitleRegeneration ?? null,
      ...(thread.titleRenamed ? { titleRenamed: true } : {}),
      lastVisitedAt: thread.lastVisitedAt,
      deletedAt: thread.deletedAt,
    },
    runs: thread.runs.map(({ error: _error, usage: _usage, ...run }) => ({
      ...run,
      providerThreadId: run.startedAt === null ? null : conversation.providerThreadId,
      rootNodeId: null,
      activeAttemptId: run.startedAt === null ? null : `${run.id}-attempt`,
      checkpointId: null,
      contextHandoffId: null,
    })),
    attempts: conversation.attempts,
    nodes: [],
    subagents: thread.subagents ?? [],
    providerSessions: [],
    providerThreads: conversation.providerThreads,
    providerTurns: conversation.providerTurns,
    runtimeRequests: thread.runtimeRequests ?? [],
    // A fork's inherited messages come first: the timeline reads their text from here.
    messages: [...(thread.inheritedItems ?? []), ...thread.items]
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .filter((item) => !rolledBack.has(String(item.runId)))
      .map((item) => ({
        id: item.messageId,
        threadId: String(item.threadId ?? thread.id),
        runId: item.runId ?? null,
        nodeId: null,
        role: item.type === "user_message" ? "user" : "assistant",
        text: item.text ?? "",
        attachments: item.attachments ?? [],
        ...(item.context === undefined ? {} : { context: item.context }),
        ...(item.delegatedCompletion === undefined ? {} : { delegatedCompletion: item.delegatedCompletion }),
        streaming: item.streaming === true,
        createdAt: item.startedAt ?? item.updatedAt,
        updatedAt: item.updatedAt,
        createdBy: item.createdBy ?? (item.type === "user_message" ? "user" : "agent"),
        creationSource: item.creationSource ?? "web",
      })),
    plans: [],
    turnItems,
    checkpointScopes: thread.checkpointScopes ?? [],
    checkpoints: thread.checkpoints ?? [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [
      ...(thread.inheritedItems ?? []).map((item) => ({
        visibility: "inherited",
        sourceThreadId: String(item.threadId),
        sourceItemId: item.id,
        item,
      })),
      ...turnItems.map((item) => ({ visibility: "local", sourceThreadId: thread.id, sourceItemId: item.id, item })),
    ].map((entry, position) => ({ position, ...entry })),
    updatedAt: thread.updatedAt,
  };
}

export function threadSnapshot(thread: ThreadDoc, sequence: number): ThreadItem {
  return { kind: "snapshot", snapshotSequence: sequence, projection: threadProjection(thread) };
}
