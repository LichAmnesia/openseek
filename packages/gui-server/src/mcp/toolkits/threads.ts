// openseek_thread_*, openseek_queue, openseek_pending_request, the attachment tools and
// send_to_user: what a thread's agent uses to find, read, steer and start threads (upstream
// apps/server/src/mcp/toolkits/{orchestrator,thread,message,attachment,project} @962ed9cb, the
// tools listed in each definition below). The worktree tools live in threadWorktree.ts.
//
// Reads come from the OrchStore; every change goes through the orchestration RPC methods, as a
// client's would. Access follows upstream's threadAccess rules (threadAccess.ts).
import { existsSync } from "node:fs";

import {
  AttachmentCreateUploadUrlInput,
  AttachmentDeleteInput,
  ChatFileAttachment,
  ChatImageAttachment,
  IsoDateTime,
  ModelSelection,
  NonNegativeInt,
  OrchestrationSearchThreadsInput,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2WorkflowOrigin,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpThreadHandoffInput,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadWaitInput,
  ProjectId,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RunId,
  RuntimeMode,
  RuntimeRequestId,
  ThreadId,
  ThreadMetadataMcpUpdateInput,
  TrimmedNonEmptyString,
  clampedPositiveInt,
} from "@openseek-gui/contracts";
import { foldSearchQuery, scoreThreadSearch } from "@openseek-gui/shared/paletteSearch";
import { topOfPinnedRunOrderKey } from "@openseek-gui/shared/pinOrderKey";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@openseek-gui/shared/toolOutput";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { isActiveRunStatus, type Json, type ThreadDoc, threadShell as threadShellOf } from "../../orch2/store.ts";
import type { McpCaller, McpToolDefinition } from "../server.ts";
import {
  actingThreadCaller,
  assertLocalEnvironment,
  call,
  dispatch,
  fail,
  firstLineTitle,
  linkOriginField,
  loadCaller,
  newCommandId,
  readThread,
  refuseAgentModePick,
  requireProject,
  required,
  resolveInteractionMode,
  resolveProjectId,
  resolveRuntimeMode,
  stableId,
  type ThreadToolsDeps,
  threadLinkFor,
  writesThreads,
  writingCaller,
} from "./threadAccess.ts";
import {
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_LIST_LIMIT,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  isSnoozed,
  LIVE_LISTED_THREAD_STATUSES,
  latestUnheldRun,
  listItemFromThread,
  TERMINAL_RUN_STATUSES,
  THREAD_READ_TRUNCATED_NOTE,
  threadDetail,
  threadRun,
  threadStatus,
  timelineItemsWithinBudget,
  timelineRows,
} from "./threadViews.ts";
import { defaultStartFromOrigin, worktreeTools } from "./threadWorktree.ts";

export type { ThreadToolsDeps } from "./threadAccess.ts";

// Keep screenshot provenance in app metadata; its recursive tree breaks model tool schemas.
export const McpAttachmentInput = Schema.Union([ChatImageAttachment.mapFields(Struct.omit(["source"])), ChatFileAttachment]);
type McpAttachment = typeof McpAttachmentInput.Type;

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const PENDING_UPLOAD_PREFIX = "pending-";
const isPendingUpload = (attachment: { readonly id: string }) => attachment.id.startsWith(PENDING_UPLOAD_PREFIX);

const handler =
  <I>(run: (input: I, caller: McpCaller) => Promise<Record<string, unknown>> | Record<string, unknown>) =>
  async (input: I, caller: McpCaller) => ({ structured: await run(input, caller) });

/** The run a user message started, or queued. */
const runOf = (deps: ThreadToolsDeps, threadId: string, messageId: string) =>
  deps.store.threads.get(threadId)?.runs.find((run) => run.userMessageId === messageId);

/** The running (not queued) turn of a thread. */
const activeTurn = (doc: ThreadDoc) => doc.runs.find((run) => isActiveRunStatus(run.status) && run.status !== "queued");

/** Queued runs in the order they will be delivered (upstream queuedRunsInDeliveryOrder). */
const queuedInOrder = (doc: ThreadDoc) =>
  doc.runs
    .filter((run) => run.status === "queued")
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal);

function queueEntry(doc: ThreadDoc, runId: string, limit: number) {
  const run = doc.runs.find((candidate) => candidate.id === runId && candidate.status === "queued");
  const message = doc.items.find((item) => item.type === "user_message" && item.messageId === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(String(message.text ?? ""));
  return { queuedRunId: run.id, text: characters.slice(0, limit).join(""), truncated: characters.length > limit };
}

/** Waits until `done` holds for the thread or `timeoutMs` passes; true when it held. */
function waitFor(deps: ThreadToolsDeps, threadId: string, done: () => boolean, timeoutMs: number): Promise<boolean> {
  if (done()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let off: () => void = () => {};
    const finish = (value: boolean) => {
      clearTimeout(timer);
      off();
      resolve(value);
    };
    const timer = setTimeout(() => finish(done()), timeoutMs);
    off = deps.store.onThread(threadId, () => {
      if (done()) finish(true);
    });
  });
}

export function threadTools(deps: ThreadToolsDeps): McpToolDefinition[] {
  /** Pending uploads by the thread that prepared them (upstream PendingUploadOwners). */
  const uploadOwners = new Map<string, string>();

  const sendMessage = async (input: {
    readonly threadId: string;
    readonly messageId: string;
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
    readonly dispatchMode?: Json;
  }) => {
    await dispatch(deps, {
      type: "message.dispatch",
      commandId: newCommandId(),
      threadId: input.threadId,
      messageId: input.messageId,
      text: input.text,
      attachments: input.attachments,
      ...(input.dispatchMode ? { dispatchMode: input.dispatchMode } : {}),
    });
    const run = runOf(deps, input.threadId, input.messageId);
    if (!run) return fail(`Thread ${input.threadId} did not record the message.`);
    return run;
  };

  const tools: McpToolDefinition[] = [
    // ---- orchestrator toolkit
    {
      name: "openseek_thread_list",
      title: "List OpenSeek threads",
      description: "List threads newest first, in one project or with `allProjects`. Page with `cursor`.",
      parameters: OrchestratorMcpThreadListInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      capability: "orchestration",
      handler: handler((input: typeof OrchestratorMcpThreadListInput.Type, caller) => {
        assertLocalEnvironment(deps, input.environmentId);
        const context = loadCaller(deps, caller);
        const projectId = input.allProjects ? null : resolveProjectId(context, input.projectId);
        if (!input.allProjects && input.projectId !== undefined) requireProject(deps, input.projectId);
        const nowMs = Date.now();
        const statuses = input.statuses === undefined || input.statuses.length === 0 ? null : new Set<string>(input.statuses);
        const titleContains = input.titleContains?.normalize("NFC").toLocaleLowerCase();
        const liveOnly = statuses !== null && [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status));
        const candidates = [...deps.store.threads.values()]
          .filter((doc) => doc.deletedAt === null && doc.archivedAt === null)
          .filter((doc) => projectId === null || doc.projectId === projectId)
          .filter((doc) => deps.store.projects.get(doc.projectId)?.deletedAt === null)
          .filter((doc) => !liveOnly || doc.runs.some((run) => isActiveRunStatus(run.status)))
          .filter((doc) => input.settled === undefined || (doc.settledOverride === "settled") === input.settled)
          .filter(
            (doc) =>
              titleContains === undefined || doc.title.normalize("NFC").toLocaleLowerCase().includes(titleContains),
          )
          .filter((doc) => input.snoozed === undefined || isSnoozed(doc, threadShellOf(doc), nowMs) === input.snoozed)
          .filter((doc) => statuses === null || statuses.has(threadStatus(threadShellOf(doc))))
          .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
        const cursor = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
        return {
          projectId,
          currentThreadId: context.caller?.id ?? null,
          threads: candidates.slice(cursor, cursor + limit).map((doc) => listItemFromThread(deps, doc, nowMs)),
          nextCursor: cursor + limit < candidates.length ? cursor + limit : null,
          total: candidates.length,
        };
      }),
    },
    {
      name: "openseek_thread_read",
      title: "Read an OpenSeek thread",
      description:
        "Read any thread by id. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId`, `textOffset=nextTextOffset`. Reading a child's final result marks it delivered. In your reply, name it as its `link` verbatim.",
      parameters: OrchestratorMcpThreadReadInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      capability: "orchestration",
      handler: handler((input: typeof OrchestratorMcpThreadReadInput.Type, caller) => {
        assertLocalEnvironment(deps, input.environmentId);
        loadCaller(deps, caller);
        const doc = readThread(deps, caller, input.threadId, `Thread ${input.threadId} was not found.`);
        const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
        const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
        const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
        const { rows, total } = timelineRows(doc, input.view ?? "messages");
        const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
        let page = rows;
        let hasMore = false;
        let hasEarlier = false;
        if (input.itemId !== undefined) {
          page = rows.filter((row) => row.sourceItemId === input.itemId);
          if (page.length === 0) return fail(`Item ${input.itemId} was not found in thread ${doc.id}.`);
        } else if (newestFirst) {
          const before = input.beforePosition ?? Number.POSITIVE_INFINITY;
          const after = input.afterPosition ?? -1;
          const window = rows.filter((row) => row.position < before && row.position > after);
          page = window.slice(-limit);
          hasEarlier = window.length > page.length;
          hasMore = rows.some((row) => row.position >= before);
        } else {
          const after = input.afterPosition ?? -1;
          const window = rows.filter((row) => row.position > after);
          page = window.slice(0, limit);
          hasMore = window.length > page.length;
          hasEarlier = rows.some((row) => row.position <= after);
        }
        const thread = threadDetail(
          deps,
          doc,
          total,
          Date.now(),
          input.afterPosition === undefined &&
            input.itemId === undefined &&
            (input.beforePosition === undefined || input.beforePosition >= total),
        );
        const recentRuns = doc.runs
          .toSorted((left, right) => right.ordinal - left.ordinal)
          .slice(0, runLimit)
          .map(threadRun);
        const { items, start } = timelineItemsWithinBudget(
          { thread, recentRuns, nextPosition: null, hasMore: false, earlierPosition: null, note: THREAD_READ_TRUNCATED_NOTE },
          page.map((row) => ({
            row,
            maxChars,
            ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
          })),
          newestFirst,
        );
        return {
          thread,
          recentRuns,
          items,
          nextPosition: (items.at(-1)?.position as number | undefined) ?? null,
          hasMore: hasMore || (!newestFirst && items.length < page.length),
          earlierPosition: hasEarlier || start > 0 ? ((items[0]?.position as number | undefined) ?? null) : null,
          ...(items.some((item) => item.textTruncated === true) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
        };
      }),
    },
    {
      name: "openseek_thread_update",
      title: "Update OpenSeek thread metadata",
      description:
        "Rename a thread (`action:'rename'` with `title`) or regenerate its title. Omit `threadId` for this thread. Workspace and branch cannot change here.",
      // Keeps the input's action/field check, which rebuilding the struct would drop.
      parameters: ThreadMetadataMcpUpdateInput.mapFields(
        Struct.assign({ environmentId: OrchestratorMcpEnvironmentTarget }),
        { unsafePreserveChecks: true },
      ),
      annotations: { destructiveHint: true, idempotentHint: false },
      capability: "orchestration",
      handler: handler(
        async (input: typeof ThreadMetadataMcpUpdateInput.Type & { readonly environmentId?: string }, caller) => {
          assertLocalEnvironment(deps, input.environmentId);
          writesThreads(deps, caller, [input.threadId]);
          const threadId = input.threadId ?? caller.threadId;
          readThread(deps, caller, threadId, `Thread ${threadId} was not found.`);
          const commandId =
            input.clientRequestId === undefined
              ? newCommandId()
              : ["command", "mcp", "thread-update", threadId, input.action, input.clientRequestId]
                  .map(encodeURIComponent)
                  .join(":");
          const { sequence } = await dispatch(deps, {
            type: "thread.metadata.update",
            commandId,
            threadId,
            ...(input.action === "rename"
              ? { title: firstLineTitle(input.title) ?? input.title }
              : { regenerateTitle: true }),
          });
          const doc = readThread(deps, caller, threadId);
          return {
            threadId,
            action: input.action,
            commandId,
            sequence,
            title: doc.title,
            titleRegeneration: doc.titleRegeneration
              ? { requestId: doc.titleRegeneration.requestId, startedAt: doc.titleRegeneration.startedAt }
              : null,
            linkedPullRequest: doc.linkedPullRequest ?? null,
            updatedAt: doc.updatedAt,
          };
        },
      ),
    },
    {
      name: "openseek_thread_send",
      title: "Send to an OpenSeek thread",
      description:
        "Send a message to any thread. The target cannot run with broader modes than yours. `mode:'auto'` starts an idle thread, steers a running turn, or queues. `queue`: new turn. `steer`: mid-turn update. `restart`: interrupt and restart. A send to a finished child thread starts a fresh task and returns its `taskId`. In your reply, name it as its `link` verbatim.",
      parameters: Schema.Struct({
        ...OrchestratorMcpThreadSendInput.fields,
        outputSchema: Schema.optional(
          Schema.Record(Schema.String, Schema.Json).annotate({
            description:
              "JSON Schema for a result the turn must return as data, read back as `output` from `openseek_thread_wait`. Never steers.",
          }),
        ),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
      capability: "orchestration",
      handler: handler(async (input: typeof OrchestratorMcpThreadSendInput.Type, caller) => {
        assertLocalEnvironment(deps, input.environmentId);
        writesThreads(deps, caller, [input.threadId]);
        const target = readThread(deps, caller, input.threadId, `Thread ${input.threadId} was not found.`);
        if (input.freshContext === true) {
          return fail("OpenSeek cannot start a thread's next turn without its earlier context yet. Send without freshContext.");
        }
        if (input.outputSchema !== undefined) {
          return fail("OpenSeek runs cannot return a result as data yet. Send without outputSchema and read the reply.");
        }
        const mode = input.mode ?? "auto";
        const messageId =
          input.clientRequestId === undefined
            ? `mcp:${crypto.randomUUID()}`
            : `mcp:send:${stableId([caller.threadId, target.id, input.clientRequestId])}`;
        const link = threadLinkFor(deps, target.id, target.title);
        const replayed = runOf(deps, target.id, messageId);
        if (replayed) {
          return {
            threadId: target.id,
            link,
            messageId,
            runId: replayed.id,
            status: replayed.status,
            delivery: replayed.startedAt === null ? "queued" : "started",
          };
        }
        const active = activeTurn(target);
        if (mode === "steer" && active) {
          return fail(
            "Steering a running turn is not available in OpenSeek yet. Send with mode 'queue' to run after it, or 'restart' to interrupt it.",
          );
        }
        const restarting = mode === "restart" && active !== undefined;
        const run = await sendMessage({
          threadId: target.id,
          messageId,
          text: input.message,
          attachments: [],
          ...(restarting ? { dispatchMode: { type: "restart_active", targetRunId: active.id } } : {}),
        });
        return {
          threadId: target.id,
          link,
          messageId,
          runId: run.id,
          status: run.status,
          delivery: restarting ? "restarted" : run.status === "queued" ? "queued" : "started",
        };
      }),
    },
    {
      name: "openseek_thread_wait",
      title: "Wait for an OpenSeek thread",
      description:
        "Wait for a thread's run. No `runId`: latest. Idle: at once. On timeout, with `next` end your turn; without, call again.",
      parameters: OrchestratorMcpThreadWaitInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      capability: "orchestration",
      handler: handler(async (input: typeof OrchestratorMcpThreadWaitInput.Type, caller) => {
        assertLocalEnvironment(deps, input.environmentId);
        loadCaller(deps, caller);
        const doc = readThread(deps, caller, input.threadId, `Thread ${input.threadId} was not found.`);
        const selected = input.runId === undefined ? latestUnheldRun(doc) : doc.runs.find((run) => run.id === input.runId);
        if (input.runId !== undefined && selected === undefined) {
          return fail(`Run ${input.runId} was not found in thread ${doc.id}.`);
        }
        if (selected === undefined) return { threadId: doc.id, runId: null, status: "idle", timedOut: false };
        const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
        const current = () => deps.store.threads.get(doc.id)?.runs.find((run) => run.id === selected.id) ?? selected;
        const settled = await waitFor(deps, doc.id, () => TERMINAL_RUN_STATUSES.has(current().status), timeoutMs);
        const run = current();
        return {
          threadId: doc.id,
          runId: run.id,
          status: run.status,
          timedOut: !settled,
          // OpenSeek threads delegate no work, so a settled run is the thread's result.
          ...(settled && input.untilDelegatedWorkSettled === true
            ? { resultRun: { runId: run.id, status: run.status } }
            : {}),
        };
      }),
    },
    {
      name: "openseek_thread_interrupt",
      title: "Interrupt an OpenSeek thread",
      description:
        "Interrupt a top-level thread's running turn. No `runId`: newest running turn. No effect when idle. For a delegate, use `task_cancel`.",
      parameters: OrchestratorMcpThreadInterruptInput,
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(async (input: typeof OrchestratorMcpThreadInterruptInput.Type, caller) => {
        assertLocalEnvironment(deps, input.environmentId);
        writesThreads(deps, caller, [input.threadId]);
        const doc = readThread(deps, caller, input.threadId, `Thread ${input.threadId} was not found.`);
        if (input.stop === true) {
          const running = activeTurn(doc);
          await dispatch(deps, { type: "thread.stop", commandId: newCommandId(), threadId: doc.id });
          return running === undefined
            ? { threadId: doc.id, runId: null, status: "no_active_run" }
            : { threadId: doc.id, runId: running.id, status: "interrupt_requested" };
        }
        const run =
          input.runId === undefined
            ? doc.runs.filter((candidate) => isActiveRunStatus(candidate.status) && candidate.status !== "queued").at(-1)
            : doc.runs.find((candidate) => candidate.id === input.runId);
        if (input.runId !== undefined && run === undefined) return fail(`Run ${input.runId} was not found in thread ${doc.id}.`);
        if (run === undefined) return { threadId: doc.id, runId: null, status: "no_active_run" };
        if (TERMINAL_RUN_STATUSES.has(run.status)) return { threadId: doc.id, runId: run.id, status: run.status };
        await dispatch(deps, { type: "run.interrupt", commandId: newCommandId(), threadId: doc.id, runId: run.id });
        return { threadId: doc.id, runId: run.id, status: "interrupt_requested" };
      }),
    },
    {
      name: "openseek_thread_handoff",
      title: "Ask to move this thread to a linked environment",
      description:
        "Move THIS thread with its code and edits. Call this even if the destination is unlinked or unknown: the move card handles linking. Stop at a safe point when the user is leaving. `environmentId` suggests a machine. Call this instead of asking in chat, then end your turn. Put remaining work in `continuationPrompt`.",
      parameters: OrchestratorMcpThreadHandoffInput,
      annotations: { destructiveHint: true, openWorldHint: true },
      capability: "orchestration",
      handler: async (_input: unknown, caller) => {
        writingCaller(deps, caller);
        return fail(
          "Moving a thread to another machine is not available in OpenSeek yet (no linked environments can take it over). Keep working here, or launch follow-up work there with openseek_thread_launch and its environmentId.",
        );
      },
    },
    // ---- thread toolkit
    {
      name: "openseek_thread_organize",
      title: "Organize a thread",
      description:
        "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread. `snooze` needs `snoozedUntil`. Settling this thread applies at turn end. A failed turn or queued message leaves it active.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        action: Schema.Literals([
          "pin",
          "unpin",
          "snooze",
          "unsnooze",
          "settle",
          "unsettle",
          "archive",
          "unarchive",
          "mark_unread",
        ]),
        snoozedUntil: Schema.optional(IsoDateTime),
      }),
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(
        async (
          input: { environmentId?: string; threadId?: string; action: string; snoozedUntil?: string },
          caller,
        ) => {
          assertLocalEnvironment(deps, input.environmentId);
          writesThreads(deps, caller, [input.threadId]);
          const doc = readThread(deps, caller, input.threadId);
          const common = { commandId: newCommandId(), threadId: doc.id };
          let command: Json;
          switch (input.action) {
            case "snooze":
              if (input.snoozedUntil === undefined) return fail("snooze requires snoozedUntil.");
              command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
              break;
            case "unsnooze":
            case "unsettle":
              command = { ...common, type: `thread.${input.action}`, reason: "user" };
              break;
            case "mark_unread":
              command = { ...common, type: "thread.mark-unread" };
              break;
            case "pin": {
              // Placed at the top of the Pinned section, as a client pin is.
              const orderKey = topOfPinnedRunOrderKey(
                [...deps.store.threads.values()]
                  .filter((thread) => thread.deletedAt === null && thread.pinnedAt != null)
                  .map((thread) => thread.pinOrderKey),
              );
              command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
              break;
            }
            default:
              command = { ...common, type: `thread.${input.action}` };
          }
          const { sequence } = await dispatch(deps, command);
          return { sequence };
        },
      ),
    },
    {
      name: "openseek_queue",
      title: "openseek_queue",
      description:
        "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. reorder: before `beforeRunId` (null: end). promote_to_steer: steer active `targetRunId` with it now. Writes fail after it leaves the queue.",
      parameters: Schema.Struct({
        action: Schema.Literals(["list", "read", "edit", "cancel", "reorder", "promote_to_steer"]),
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        queuedRunId: Schema.optional(RunId),
        text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
        beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true } as never),
        targetRunId: Schema.optional(RunId),
        cursor: Schema.optional(NonNegativeInt),
        limit: Schema.optional(clampedPositiveInt(100)),
      }),
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(
        async (
          input: {
            action: "list" | "read" | "edit" | "cancel" | "reorder" | "promote_to_steer";
            environmentId?: string;
            threadId?: string;
            queuedRunId?: string;
            text?: string;
            beforeRunId?: string | null;
            targetRunId?: string;
            cursor?: number;
            limit?: number;
          },
          caller,
        ) => {
          assertLocalEnvironment(deps, input.environmentId);
          if (input.action === "list" || input.action === "read") {
            loadCaller(deps, caller);
            const doc = readThread(deps, caller, input.threadId);
            if (input.action === "list") {
              const runs = queuedInOrder(doc);
              const cursor = input.cursor ?? 0;
              const end = cursor + (input.limit ?? 20);
              return {
                items: runs.slice(cursor, end).flatMap((run) => {
                  const entry = queueEntry(doc, run.id, 1000);
                  return entry === undefined ? [] : [entry];
                }),
                nextCursor: end < runs.length ? end : null,
              };
            }
            const queuedRunId = required(input.queuedRunId, "queuedRunId");
            return queueEntry(doc, queuedRunId, 16000) ?? fail("The queued message was not found.");
          }
          writesThreads(deps, caller, [input.threadId]);
          const runId = required(input.queuedRunId, "queuedRunId");
          const doc = readThread(deps, caller, input.threadId);
          const common = { commandId: newCommandId(), threadId: doc.id };
          switch (input.action) {
            case "edit":
              return dispatch(deps, { ...common, type: "queued-run.edit", runId, text: required(input.text, "text") });
            case "reorder":
              return dispatch(deps, {
                ...common,
                type: "queued-run.reorder",
                runId,
                beforeRunId: required(input.beforeRunId, "beforeRunId"),
              });
            case "promote_to_steer":
              return dispatch(deps, {
                ...common,
                type: "queued-message.promote-to-steer",
                queuedRunId: runId,
                targetRunId: required(input.targetRunId, "targetRunId"),
              });
            default:
              return dispatch(deps, { ...common, type: "queued-run.cancel", runId });
          }
        },
      ),
    },
    {
      name: "openseek_pending_request",
      title: "openseek_pending_request",
      description:
        "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer one with `answers`; this cannot approve a permission request.",
      parameters: Schema.Struct({
        action: Schema.Literals(["list", "read", "respond"]),
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        requestId: Schema.optional(RuntimeRequestId),
        answers: Schema.optional(ProviderUserInputAnswers),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
      capability: "orchestration",
      handler: handler(
        async (
          input: {
            action: "list" | "read" | "respond";
            environmentId?: string;
            threadId?: string;
            requestId?: string;
            answers?: unknown;
          },
          caller,
        ) => {
          assertLocalEnvironment(deps, input.environmentId);
          const readQuestion = (requestId: string) => {
            const doc = readThread(deps, caller, input.threadId);
            const request = (doc.runtimeRequests ?? []).find(
              (candidate) => candidate.id === requestId && candidate.kind === "user_input",
            );
            const item = doc.items.find(
              (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
            );
            if (request === undefined || item === undefined) {
              return fail("The pending user-input request was not found.");
            }
            if (request.status !== "pending") {
              return fail(
                request.status === "resolved"
                  ? "The user-input request was already answered."
                  : `The user-input request is no longer pending (${String(request.status)}).`,
              );
            }
            return { doc, item };
          };
          if (input.action === "list") {
            loadCaller(deps, caller);
            const doc = readThread(deps, caller, input.threadId);
            return {
              requestIds: (doc.runtimeRequests ?? [])
                .filter((request) => request.kind === "user_input" && request.status === "pending")
                .map((request) => request.id),
            };
          }
          if (input.action === "read") {
            loadCaller(deps, caller);
            const requestId = required(input.requestId, "requestId");
            return { requestId, questions: readQuestion(requestId).item.questions };
          }
          writesThreads(deps, caller, [input.threadId]);
          const requestId = required(input.requestId, "requestId");
          const answers = required(input.answers, "answers");
          const { doc } = readQuestion(requestId);
          return dispatch(deps, {
            type: "runtime-request.respond",
            threadId: doc.id,
            commandId: newCommandId(),
            requestId,
            answers,
          });
        },
      ),
    },
    {
      name: "openseek_thread_configure",
      title: "openseek_thread_configure",
      description:
        "Read a thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`. Omit `threadId` for this thread. Permission modes stay. Values from `orchestrator_capabilities`.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        modelSelection: Schema.optional(ModelSelection),
      }),
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(
        async (input: { environmentId?: string; threadId?: string; modelSelection?: typeof ModelSelection.Type }, caller) => {
          assertLocalEnvironment(deps, input.environmentId);
          if (input.modelSelection === undefined) {
            loadCaller(deps, caller);
            const doc = readThread(deps, caller, input.threadId);
            return {
              threadId: doc.id,
              modelSelection: doc.modelSelection,
              runtimeMode: doc.runtimeMode,
              interactionMode: doc.interactionMode,
            };
          }
          const { limits } = writesThreads(deps, caller, [input.threadId]);
          const modelSelection = input.modelSelection;
          const doc = readThread(deps, caller, input.threadId);
          refuseAgentModePick(deps, {
            callerRuntimeMode: limits.runtimeMode,
            instanceId: modelSelection.instanceId,
            picked: modelSelection.options as never,
            held:
              doc.modelSelection.instanceId === modelSelection.instanceId
                ? (doc.modelSelection.options as never)
                : undefined,
          });
          const type = doc.providerInstanceId === modelSelection.instanceId ? "thread.model-selection.set" : "provider.switch";
          return dispatch(deps, { type, threadId: doc.id, commandId: newCommandId(), modelSelection });
        },
      ),
    },
    {
      name: "openseek_thread_transfer",
      title: "openseek_thread_transfer",
      description:
        "Move context between threads. Omit `threadId` for this thread. fork: copy it from `sourcePoint` (default latest stable run) into a new thread with the same setup; no turn runs yet. merge_back: merge it from `sourcePoint` into a related `targetThreadId` in the same project. status: its context transfers.",
      parameters: Schema.Struct({
        action: Schema.Literals(["fork", "merge_back", "status"]),
        environmentId: OrchestratorMcpEnvironmentTarget,
        threadId: Schema.optional(ThreadId),
        sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
        targetThreadId: Schema.optional(ThreadId),
        title: Schema.optional(TrimmedNonEmptyString),
      }),
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(
        async (
          input: {
            action: "fork" | "merge_back" | "status";
            environmentId?: string;
            threadId?: string;
            sourcePoint?: unknown;
            targetThreadId?: string;
            title?: string;
          },
          caller,
        ) => {
          assertLocalEnvironment(deps, input.environmentId);
          if (input.action === "status") {
            loadCaller(deps, caller);
            const doc = readThread(deps, caller, input.threadId);
            return { transfers: contextTransfers(deps, doc) };
          }
          const context = writesThreads(deps, caller, [input.threadId, input.targetThreadId]);
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" };
          const doc = readThread(deps, caller, input.threadId);
          const commandId = newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = required(input.targetThreadId, "targetThreadId");
            readThread(deps, caller, targetThreadId);
            const { sequence } = await dispatch(deps, {
              type: "thread.merge_back",
              commandId,
              sourceThreadId: doc.id,
              targetThreadId,
              sourcePoint,
              createdBy: "agent",
              creationSource: "mcp",
            });
            return { sequence, targetThreadId };
          }
          const targetThreadId = `${commandId}:fork`;
          const title = firstLineTitle(input.title);
          const { sequence } = await dispatch(deps, {
            type: "thread.fork",
            commandId,
            sourceThreadId: doc.id,
            targetThreadId,
            sourcePoint,
            ...(title === undefined ? {} : { title }),
            // Derived work carries the link that started it (else the source's, in forkThread).
            ...linkOriginField(context),
            createdBy: "agent",
            creationSource: "mcp",
          });
          return { sequence, targetThreadId };
        },
      ),
    },
    {
      name: "openseek_thread_search",
      title: "openseek_thread_search",
      description:
        "Search active threads by title, branch, PR, project, then message text. Skips subagent threads. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        ...OrchestrationSearchThreadsInput.fields,
        projectId: Schema.optional(ProjectId),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
      capability: "orchestration",
      handler: handler(
        async (input: { environmentId?: string; query: string; limit?: number; projectId?: string }, caller) => {
          assertLocalEnvironment(deps, input.environmentId);
          const { caller: parent } = loadCaller(deps, caller);
          // One project, else the caller's, else all outside a thread.
          return {
            currentThreadId: parent?.id ?? null,
            matches: await searchThreads(deps, input.query, input.limit ?? 50, input.projectId ?? parent?.projectId),
          };
        },
      ),
    },
    // ---- message toolkit
    {
      name: SEND_TO_USER_TOOL_NAME,
      title: "Send a message to the user",
      description:
        "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
      parameters: Schema.Struct({
        message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH)).annotate({
          description: "Markdown, shown verbatim.",
        }),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      capability: "orchestration",
      // The tool call itself is the message: the thread's timeline shows its input.
      handler: handler((input: { message: string }, caller) => {
        actingThreadCaller(deps, caller);
        return { sentMessage: input.message, message: "Shown to the user. Don't repeat it." };
      }),
    },
    // ---- attachment toolkit
    {
      name: "openseek_attachment_prepare_upload",
      title: "openseek_attachment_prepare_upload",
      description:
        "Get an upload URL. POST the file's exact bytes to `uploadUrl` (else this server's `relativeUrl`), then send via `openseek_thread_send_attachments` with the returned `attachmentId`.",
      parameters: Schema.Struct({ upload: AttachmentCreateUploadUrlInput }),
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(async (input: { upload: unknown }, caller) => {
        writingCaller(deps, caller);
        const result = await call<{ attachmentId: string; relativeUrl: string; expiresAt: number }>(
          deps,
          "attachments.createUploadUrl",
          input.upload,
        );
        uploadOwners.set(result.attachmentId, caller.threadId);
        const origin = deps.origin?.();
        return origin === undefined ? result : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
      }),
    },
    {
      name: "openseek_attachment_discard",
      title: "openseek_attachment_discard",
      description: "Discard a pending upload (not a sent attachment).",
      parameters: AttachmentDeleteInput,
      annotations: { destructiveHint: true },
      capability: "orchestration",
      handler: handler(async (input: { attachmentId: string }, caller) => {
        writingCaller(deps, caller);
        if (uploadOwners.get(input.attachmentId) !== caller.threadId) {
          return fail("Only the caller that prepared a pending upload can discard it.");
        }
        await call(deps, "attachments.delete", { attachmentId: input.attachmentId });
        uploadOwners.delete(input.attachmentId);
        return {};
      }),
    },
    {
      name: "openseek_thread_send_attachments",
      title: "openseek_thread_send_attachments",
      description:
        "Send uploaded attachments as a new message to a thread. No retry key. Target modes cannot exceed yours. Success does not mean the provider read them or finished.",
      parameters: Schema.Struct({
        threadId: Schema.optional(ThreadId),
        message: Schema.optional(Schema.String.check(Schema.isMaxLength(120000))),
        attachments: Schema.Array(McpAttachmentInput).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
      capability: "orchestration",
      handler: handler(
        async (input: { threadId?: string; message?: string; attachments: ReadonlyArray<McpAttachment> }, caller) => {
          writesThreads(deps, caller, [input.threadId]);
          const doc = readThread(deps, caller, input.threadId);
          if (doc.archivedAt !== null) return fail("Unarchive the target thread before sending attachments.");
          const owned = new Map(
            [...(doc.inheritedItems ?? []), ...doc.items]
              .filter((item) => item.type === "user_message")
              .flatMap((item) => (item.attachments as Json[] | undefined) ?? [])
              .map((attachment) => [String(attachment.id), attachment] as const),
          );
          const attachments = input.attachments.map((attachment) =>
            isPendingUpload(attachment)
              ? attachment
              : (owned.get(attachment.id) ??
                fail("Attachments must be pending uploads or already belong to the target thread.")),
          );
          const messageId = newCommandId();
          const run = await sendMessage({ threadId: doc.id, messageId, text: input.message ?? "", attachments });
          for (const attachment of input.attachments) uploadOwners.delete(attachment.id);
          return { threadId: doc.id, messageId, runId: run.id, status: run.status };
        },
      ),
    },
    // ---- project toolkit (thread launch and import)
    {
      name: "openseek_thread_launch",
      title: "openseek_thread_launch",
      description:
        "Create a top-level thread in its workspace before starting. Task in `message`. Omit `projectId`, model and modes to inherit yours (outside a thread, pass `projectId` or `scratch`); modes cannot exceed yours. On error or lost reply, reuse `clientRequestId`. Follow it with `openseek_thread_read` or `openseek_thread_wait`. Mention it with its `link`.",
      parameters: LaunchInput,
      annotations: { destructiveHint: true, openWorldHint: true },
      capability: "orchestration",
      handler: handler((input: typeof LaunchInput.Type, caller) => launchThread(deps, input, caller)),
    },
    {
      name: "openseek_thread_import",
      title: "openseek_thread_import",
      description:
        "Create a thread here that continues a conversation handed off from another OpenSeek environment. `messages` become its history; `continuationPrompt` starts its first run. A retry with the same `source` returns the same thread.",
      parameters: OrchestratorMcpThreadImportInput,
      annotations: { destructiveHint: true, idempotentHint: true },
      capability: "orchestration",
      // The receiving half of a move, which only arrives over a link; OpenSeek has none.
      handler: async (_input: unknown, caller) => {
        writingCaller(deps, caller);
        return fail("Only a linked environment moving a thread here can import one.");
      },
    },
  ];
  return [...tools, ...worktreeTools(deps)];
}

const LaunchInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(
    Schema.Boolean.annotate({
      description: "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
    }),
  ),
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workspaceStrategy: Schema.optional(
    OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
      description:
        "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default, not your worktree. Uncommitted edits are not copied.",
    }),
  ),
  message: Schema.optional(
    Schema.String.check(Schema.isMaxLength(120000)).annotate({
      description: "First prompt. Omit it and `attachments` for idle.",
    }),
  ),
  attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description: "As in `openseek_thread_send`. Needs `message`.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
});

/** upstream t3_thread_launch: a top-level thread, started with the caller's modes at most. */
async function launchThread(deps: ThreadToolsDeps, input: typeof LaunchInput.Type, mcpCaller: McpCaller) {
  assertLocalEnvironment(deps, input.environmentId);
  const context = writingCaller(deps, mcpCaller);
  const { caller, limits } = context;
  const runtimeMode = resolveRuntimeMode(limits.runtimeMode, input.runtimeMode);
  const interactionMode = resolveInteractionMode(limits.interactionMode, input.interactionMode);
  const attachments = input.attachments ?? [];
  if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0) {
    return fail("Title generation requires a message or attachments. No thread was created.");
  }
  if (input.outputSchema !== undefined) {
    return fail("OpenSeek runs cannot return a result as data yet. Launch without outputSchema and read the reply.");
  }
  if (attachments.some((attachment) => !isPendingUpload(attachment))) {
    return fail("A new thread accepts only pending attachment uploads.");
  }
  if (input.scratch === true && (input.projectId !== undefined || input.workspaceStrategy !== undefined)) {
    return fail("scratch:true picks its own project and folder; omit projectId and workspaceStrategy.");
  }
  const projectId =
    input.scratch === true
      ? (await call<{ projectId: string }>(deps, "projects.ensureScratch", {})).projectId
      : resolveProjectId(context, input.projectId);
  // A retry with the same key replays the first launch: its ids derive from the caller and the key.
  const threadId =
    input.clientRequestId === undefined
      ? `mcp:${crypto.randomUUID()}`
      : `mcp:launch:${stableId([caller?.id ?? mcpCaller.threadId, input.clientRequestId])}`;
  const messageId = `${threadId}:message`;
  const launched = deps.store.threads.get(threadId);
  const replaying = launched !== undefined && launched.deletedAt === null;
  if (replaying && launched.projectId !== projectId) return fail("A launch retry must use the original project.");

  if (!replaying) {
    const project = requireProject(deps, projectId);
    let strategy = input.workspaceStrategy as Json | undefined;
    if (strategy?.type === "existing_worktree") {
      const refs = await call<{ refs: ReadonlyArray<{ worktreePath?: string | null }> }>(deps, "vcs.listRefs", {
        cwd: project.workspaceRoot,
        refKind: "local",
        limit: 100_000,
      });
      const path = String(strategy.worktreePath);
      if (!existsSync(path) || !refs.refs.some((ref) => ref.worktreePath === path)) {
        return fail(`\`${path}\` is not a worktree of project ${projectId}.`);
      }
    }
    if (strategy?.type === "worktree" && strategy.startFromOrigin === undefined) {
      strategy = { ...strategy, startFromOrigin: defaultStartFromOrigin(deps, projectId) };
    }
    const modelSelection = (input.modelSelection ??
      caller?.modelSelection ??
      project.defaultModelSelection ??
      fail(`Pass modelSelection: project ${projectId} has no default model.`)) as Json;
    if (input.modelSelection !== undefined) {
      refuseAgentModePick(deps, {
        callerRuntimeMode: limits.runtimeMode,
        instanceId: input.modelSelection.instanceId,
        picked: input.modelSelection.options as never,
        held:
          caller !== undefined && caller.modelSelection.instanceId === input.modelSelection.instanceId
            ? (caller.modelSelection.options as never)
            : undefined,
      });
    }
    const title = firstLineTitle(input.title) ?? input.title;
    await call(deps, "orchestration.launchThread", {
      commandId: newCommandId(),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode,
      interactionMode,
      workspaceStrategy: strategy ?? { type: "root" },
      creationSource: "mcp",
      // A linked client's thread, or one its thread starts, carries the link (upstream startsThreads).
      ...linkOriginField(context),
    });
    // The thread keeps the title it was given unless asked to generate one.
    if (input.generateTitle !== true) {
      await dispatch(deps, { type: "thread.metadata.update", commandId: newCommandId(), threadId, title });
    }
    // A worker gets its caller's tools as they are now; later changes stay with the caller.
    if (caller?.toolOverrides !== undefined) {
      await dispatch(deps, {
        type: "thread.tool-overrides.set",
        commandId: newCommandId(),
        threadId,
        toolOverrides: caller.toolOverrides,
      });
    }
  }
  // A blank message is no message: clients that fill every optional field send "".
  const hasMessage = Boolean(input.message?.trim()) || attachments.length > 0;
  if (hasMessage && runOf(deps, threadId, messageId) === undefined) {
    await dispatch(deps, {
      type: "message.dispatch",
      commandId: newCommandId(),
      threadId,
      messageId,
      text: input.message ?? "",
      attachments,
    });
  }
  const thread = deps.store.threads.get(threadId) ?? fail(`Thread ${threadId} was not created.`);
  const run = runOf(deps, threadId, messageId);
  return {
    threadId,
    link: threadLinkFor(deps, threadId, thread.title),
    projectId: thread.projectId,
    modelSelection: thread.modelSelection,
    runId: run?.id ?? null,
    status: run?.status ?? null,
  };
}

/**
 * The thread's context transfers, from what OpenSeek records of them: a fork carries its
 * source's conversation into the new thread, and a merge-back waits on its target until the
 * target's next turn takes it (consumed merges are not kept).
 */
function contextTransfers(deps: ThreadToolsDeps, doc: ThreadDoc): Json[] {
  const transfers: Json[] = [];
  const forkOf = (child: ThreadDoc) =>
    child.lineage?.relationshipToParent === "fork"
      ? [
          {
            id: `fork:${child.id}`,
            sourceThreadId: child.lineage.parentThreadId,
            targetThreadId: child.id,
            status: "resolved_portable",
          },
        ]
      : [];
  transfers.push(...forkOf(doc));
  for (const other of deps.store.threads.values()) {
    if (other.deletedAt !== null || other.id === doc.id) continue;
    if (other.lineage?.parentThreadId === doc.id) transfers.push(...forkOf(other));
    if (other.pendingMergeBack?.sourceThreadId === doc.id) {
      transfers.push({
        id: `merge_back:${doc.id}:${other.id}`,
        sourceThreadId: doc.id,
        targetThreadId: other.id,
        status: "pending",
      });
    }
  }
  if (doc.pendingMergeBack) {
    transfers.push({
      id: `merge_back:${doc.pendingMergeBack.sourceThreadId}:${doc.id}`,
      sourceThreadId: doc.pendingMergeBack.sourceThreadId,
      targetThreadId: doc.id,
      status: "pending",
    });
  }
  return transfers;
}

/**
 * Title, branch and project matches ranked as the command palette ranks them, then message
 * matches for the remaining threads (upstream ThreadSearch.searchThreads).
 */
async function searchThreads(deps: ThreadToolsDeps, query: string, limit: number, projectId: string | undefined) {
  const normalizedQuery = foldSearchQuery(query);
  const now = Date.now();
  const candidates = [...deps.store.threads.values()].filter((doc) => {
    const project = deps.store.projects.get(doc.projectId);
    return (
      doc.deletedAt === null &&
      doc.archivedAt === null &&
      project !== undefined &&
      project.deletedAt === null &&
      (projectId === undefined || doc.projectId === projectId)
    );
  });
  const titleRanked = candidates
    .flatMap((doc) => {
      const lastUser = doc.items.findLast((item) => item.type === "user_message");
      const match = scoreThreadSearch(
        normalizedQuery,
        {
          id: doc.id,
          title: doc.title,
          branch: doc.branch,
          projectTitle: deps.store.projects.get(doc.projectId)?.title ?? null,
          activityAt: Date.parse(String(lastUser?.startedAt ?? doc.createdAt)),
          settled: doc.settledOverride === "settled",
          pinned: doc.pinnedAt != null,
        },
        now,
        { picks: false },
      );
      return match === null ? [] : [{ doc, score: match.score }];
    })
    .toSorted((left, right) => right.score - left.score);
  const titleHits = titleRanked.slice(0, limit).map(({ doc }) => ({
    threadId: doc.id,
    projectId: doc.projectId,
    title: doc.title,
    link: threadLinkFor(deps, doc.id, doc.title),
    source: "title",
  }));
  // The message slots are for threads the titles miss.
  const shown = new Set(titleRanked.map(({ doc }) => doc.id));
  const { matches } = await call<{
    matches: ReadonlyArray<{ threadId: string; projectId: string; source: string; snippet: string; messageCreatedAt: string | null }>;
  }>(deps, "orchestration.searchThreads", {
    query,
    limit: 50,
    ...(projectId === undefined ? {} : { projectIds: [projectId] }),
  });
  const messageHits = matches
    .filter((match) => !shown.has(match.threadId))
    .flatMap((match) => {
      const doc = deps.store.threads.get(match.threadId);
      return doc === undefined
        ? []
        : [
            {
              threadId: match.threadId,
              projectId: match.projectId,
              title: doc.title,
              link: threadLinkFor(deps, doc.id, doc.title),
              source: match.source,
              snippet: match.snippet,
              messageCreatedAt: match.messageCreatedAt,
            },
          ];
    });
  // Titles come first, but a fifth of the slots stay for message matches.
  const messageSlots = Math.min(messageHits.length, Math.floor(limit / 5));
  return [...titleHits.slice(0, limit - messageSlots), ...messageHits].slice(0, limit);
}
