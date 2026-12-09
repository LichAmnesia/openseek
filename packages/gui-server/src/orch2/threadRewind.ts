// Rewinding a thread to a checkpoint (upstream checkpoint.rollback) and forking a thread from
// one of its runs (upstream thread.fork).
//
// A rewind marks every run after the checkpoint rolled_back (clients hide their items), marks
// the later checkpoints stale, and, when asked, puts the checkout's files back. The runner's
// conversation state is dropped, so the next turn rebuilds it from the history that is left.
import type { Checkpointer } from "./checkpoints.ts";
import { isActiveRunStatus, type Json, type OrchStore, type RunDoc, type ThreadDoc } from "./store.ts";

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another thread or a side chat. Rewind the conversation without restoring files instead, or delete side chats you no longer need.";

/** Runs that count as the thread's turns, in the order they ran. */
export function countedRuns(doc: ThreadDoc): RunDoc[] {
  return doc.runs
    .filter((run) => run.startedAt !== null && run.status !== "rolled_back" && run.status !== "queued")
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** A thread's own worktree that no other live thread works in. */
function restoreIsolated(store: OrchStore, doc: ThreadDoc): boolean {
  if (doc.worktreePath === null) return false;
  for (const other of store.threads.values()) {
    if (other.id !== doc.id && other.deletedAt === null && other.worktreePath === doc.worktreePath) return false;
  }
  return true;
}

export async function rollbackThread(
  store: OrchStore,
  doc: ThreadDoc,
  command: Json,
  checkpointer: Checkpointer | undefined,
  now: string,
): Promise<{ error: string } | { ok: true }> {
  if (doc.runs.some((run) => isActiveRunStatus(run.status) && run.status !== "queued")) {
    return { error: "Interrupt the current turn before reverting checkpoints." };
  }
  const checkpoints = doc.checkpoints ?? [];
  const target = checkpoints.find((c) => c.id === command.checkpointId);
  if (!target) return { error: `Checkpoint ${String(command.checkpointId)} was not found.` };
  if (target.scopeId !== command.scopeId) {
    return { error: `Checkpoint ${String(target.id)} belongs to scope ${String(target.scopeId)}, not ${String(command.scopeId)}.` };
  }
  const restoreFiles = command.restoreFiles !== false;
  if (target.status === "stale" || (target.status !== "ready" && restoreFiles)) {
    return { error: `Checkpoint ${String(target.id)} is ${String(target.status)} and cannot be restored.` };
  }
  if (restoreFiles && !restoreIsolated(store, doc)) return { error: SHARED_WORKSPACE_RESTORE_MESSAGE };
  const restore = checkpointer?.restore?.bind(checkpointer);
  if (restoreFiles && !restore) return { error: "File restore is not available here." };
  const turn = typeof target.appRunOrdinal === "number" ? target.appRunOrdinal : 0;
  const discarded = countedRuns(doc).filter((run) => run.ordinal > turn);

  if (restoreFiles && restore) {
    try {
      await restore(String(doc.worktreePath), String(target.ref));
    } catch (cause) {
      return { error: `Could not restore files: ${cause instanceof Error ? cause.message : String(cause)}` };
    }
  }
  for (const run of discarded) {
    run.status = "rolled_back";
    run.completedAt = now;
  }
  const targetIndex = checkpoints.indexOf(target);
  checkpoints.forEach((checkpoint, index) => {
    if (index > targetIndex && checkpoint.status !== "stale") checkpoint.status = "stale";
  });
  doc.wire = undefined;
  return { ok: true };
}

/** The run a fork starts after; null when nothing stable has run yet. */
function sourceRun(doc: ThreadDoc, point: Json): RunDoc | null {
  switch (point.type) {
    case "latest_stable":
      return countedRuns(doc).findLast((run) => FORKABLE.has(run.status)) ?? null;
    case "run":
      return doc.runs.find((run) => run.id === point.runId) ?? null;
    case "checkpoint": {
      const checkpoint = (doc.checkpoints ?? []).find((c) => c.id === point.checkpointId);
      return checkpoint?.runId ? (doc.runs.find((run) => run.id === checkpoint.runId) ?? null) : null;
    }
    default:
      return null;
  }
}

const FORKABLE = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** A new thread that carries its source's conversation up to (and including) one run. */
export function forkThread(store: OrchStore, command: Json, now: string): { error: string } | { doc: ThreadDoc } {
  const source = store.threads.get(String(command.sourceThreadId));
  if (!source || source.deletedAt !== null) return { error: `Thread ${String(command.sourceThreadId)} was not found.` };
  const targetId = String(command.targetThreadId);
  if (store.threads.has(targetId)) return { error: `Thread ${targetId} already exists.` };
  if (command.sideChat === true && source.lineage?.sideChat === true) {
    return { error: "A side chat cannot start another side chat." };
  }
  const point = (command.sourcePoint as Json | undefined) ?? { type: "latest_stable" };
  const run = sourceRun(source, point);
  if (run === null && !(command.sideChat === true && point.type === "latest_stable")) {
    return { error: `No stable source run was found for fork source ${String(point.type)}.` };
  }
  if (run !== null && !FORKABLE.has(run.status)) {
    return { error: `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.` };
  }
  // Everything the source showed up to the end of that run: inherited items, then its own.
  const kept = new Set(run === null ? [] : countedRuns(source).filter((r) => r.ordinal <= run.ordinal).map((r) => r.id));
  const own = source.items.filter((item) => kept.has(String(item.runId)));
  const inheritedItems = [...(source.inheritedItems ?? []), ...own].map((item) => structuredClone(item));
  const doc: ThreadDoc = {
    id: targetId,
    projectId: source.projectId,
    title: typeof command.title === "string" && command.title.trim() ? command.title.trim() : `${source.title} fork`,
    providerInstanceId: source.providerInstanceId,
    modelSelection: source.modelSelection,
    runtimeMode: source.runtimeMode,
    interactionMode: source.interactionMode,
    branch: source.branch,
    worktreePath: source.worktreePath,
    ...(source.toolOverrides ? { toolOverrides: source.toolOverrides } : {}),
    // Derived work keeps the linked environment that started it (upstream linkOrigin).
    ...((command.linkOrigin ?? source.linkOrigin) ? { linkOrigin: (command.linkOrigin ?? source.linkOrigin) as Json } : {}),
    createdBy: String(command.createdBy ?? "user"),
    creationSource: String(command.creationSource ?? "web"),
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    lastVisitedAt: null,
    runs: [],
    items: [],
    lineage: {
      parentThreadId: source.id,
      relationshipToParent: "fork",
      rootThreadId: source.lineage?.rootThreadId ?? source.id,
      ...(command.sideChat === true ? { sideChat: true } : {}),
    },
    forkedFrom: run === null ? null : { type: "run", threadId: source.id, runId: run.id },
    inheritedItems,
  };
  // OpenSeek's own conversation state carries the tool calls and results, which the transcript
  // text alone loses ("I never actually ran the edit"). It ends at the source's latest run, so it
  // fits a fork from there; a Claude or Codex session id is never shared between threads.
  const latest = countedRuns(source).at(-1);
  if (run !== null && latest?.id === run.id && Array.isArray(source.wire)) doc.wire = structuredClone(source.wire);
  return { doc };
}

const HANDOFF_MESSAGES = 40;
const HANDOFF_CHARS = 4000;

/**
 * thread.merge_back: what a fork said since it was forked goes to its parent's next turn.
 * Upstream records a context transfer the parent's provider reads; here the fork's own
 * conversation up to the chosen run becomes a handoff block in the parent's next prompt.
 */
export function mergeBack(store: OrchStore, command: Json): { error: string } | { target: ThreadDoc } {
  const source = store.threads.get(String(command.sourceThreadId));
  const target = store.threads.get(String(command.targetThreadId));
  if (!source || source.deletedAt !== null) return { error: `Thread ${String(command.sourceThreadId)} was not found.` };
  if (source.lineage?.relationshipToParent !== "fork" || source.lineage.parentThreadId !== command.targetThreadId) {
    return { error: `Thread ${source.id} is not a fork of ${String(command.targetThreadId)}.` };
  }
  if (!target || target.deletedAt !== null || target.archivedAt !== null) {
    return { error: `Thread ${String(command.targetThreadId)} is archived or deleted.` };
  }
  if (target.runs.some((run) => isActiveRunStatus(run.status) || run.status === "queued")) {
    return { error: "Finish or stop the target thread's active work and clear its queue before merging back." };
  }
  if (target.pendingMergeBack && target.pendingMergeBack.sourceThreadId !== source.id) {
    return {
      error: `Thread ${target.id} already has pending context from another side chat or fork. Send a message there first.`,
    };
  }
  const point = (command.sourcePoint as Json | undefined) ?? { type: "latest_stable" };
  const run = sourceRun(source, point);
  if (run === null) return { error: `No stable source run was found for merge-back source ${String(point.type)}.` };
  if (run.status !== "completed") {
    return { error: `Merge-back source run ${run.id} is ${run.status}; only provider-finished runs are supported.` };
  }
  const kept = new Set(countedRuns(source).filter((r) => r.ordinal <= run.ordinal).map((r) => r.id));
  const messages = source.items
    .filter((item) => kept.has(String(item.runId)))
    .filter((item) => item.type === "user_message" || item.type === "assistant_message")
    .filter((item) => String(item.text ?? "").trim() !== "")
    .slice(-HANDOFF_MESSAGES)
    .map((item) => {
      const text = String(item.text);
      const clipped = text.length > HANDOFF_CHARS ? `${text.slice(0, HANDOFF_CHARS)}…` : text;
      return `${item.type === "user_message" ? "User" : "Assistant"}: ${clipped}`;
    });
  if (messages.length === 0) return { error: `Fork ${source.title} has nothing to merge back yet.` };
  const context =
    `<context_handoff strategy="merge_back" fromThread=${JSON.stringify(source.title)} threadId=${JSON.stringify(source.id)}>\n` +
    "This conversation was forked; what follows happened in the fork after that point. Treat it as part of this thread's history.\n\n" +
    `${messages.join("\n\n")}\n</context_handoff>`;
  target.pendingMergeBack = { sourceThreadId: source.id, sourceRunId: run.id, context };
  return { target };
}
