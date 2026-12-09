// What the thread tools show an agent: list rows, a thread's detail, its runs and a page of its
// timeline (upstream apps/server/src/mcp/OrchestratorMcpService.ts @962ed9cb: listItemFromShell,
// threadDetail, threadRun, turnItemText, timelineItemsWithinBudget), read from the OrchStore.
import type { ThreadPullRequestLink } from "@openseek-gui/contracts";
import { threadPullRequestUpdatedAtMs, visibleThreadPullRequests } from "@openseek-gui/shared/threadPullRequests";

import { type Json, type RunDoc, type ThreadDoc, threadProjection, threadShell } from "../../orch2/store.ts";
import { type ThreadToolsDeps, threadLinkFor } from "./threadAccess.ts";

export const DEFAULT_THREAD_LIST_LIMIT = 10;
export const DEFAULT_THREAD_READ_LIMIT = 10;
export const DEFAULT_THREAD_RUN_LIMIT = 10;
export const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
export const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;

export const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);

const ms = (iso: unknown) => (typeof iso === "string" ? Date.parse(iso) : Number.NaN);

/** The thread's status as agents see it: its live activity first (upstream threadStatus). */
export function threadStatus(shell: Json): string {
  if (shell.activityRunStatus != null) return String(shell.activityRunStatus);
  return String(shell.status);
}

export const LIVE_LISTED_THREAD_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

function threadSettlement(doc: ThreadDoc) {
  const settled = doc.settledOverride === "settled";
  return { settled, settledAt: settled && doc.settledAt != null ? doc.settledAt : null };
}

/** A snooze holds until its time, unless an error or an approval woke the thread (upstream isSnoozed). */
export function isSnoozed(doc: ThreadDoc, shell: Json, nowMs: number): boolean {
  const until = ms(doc.snoozedUntil);
  if (Number.isNaN(until) || until <= nowMs) return false;
  const snoozedAt = ms(doc.snoozedAt);
  const pending = shell.pendingRuntimeRequest as { createdAt?: string } | null;
  // OpenSeek's runtime requests are approvals, which always wake a snoozed thread.
  if (pending != null) return false;
  const completed = ms(shell.latestRunCompletedAt);
  const wokeOnError = shell.status === "failed" && (Number.isNaN(snoozedAt) || completed > snoozedAt);
  return !wokeOnError;
}

function threadSnooze(doc: ThreadDoc, shell: Json, nowMs: number) {
  const snoozed = isSnoozed(doc, shell, nowMs);
  return { snoozed, snoozedUntil: snoozed && doc.snoozedUntil != null ? doc.snoozedUntil : null };
}

function threadPullRequests(doc: ThreadDoc, includeLinks = true) {
  const visible = visibleThreadPullRequests((doc.pullRequests ?? []) as unknown as ThreadPullRequestLink[]);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter((link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed");
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: link.host.toLowerCase(),
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

const lineage = (shell: Json) =>
  shell.lineage as { parentThreadId: string | null; relationshipToParent: "fork" | "subagent" | null };

const model = (doc: ThreadDoc) => String(doc.modelSelection.model ?? "");

export function listItemFromThread(deps: ThreadToolsDeps, doc: ThreadDoc, nowMs: number): Json {
  const shell = threadShell(doc);
  return {
    threadId: doc.id,
    projectId: doc.projectId,
    title: doc.title,
    link: threadLinkFor(deps, doc.id, doc.title),
    createdBy: doc.createdBy,
    creationSource: doc.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: String(doc.modelSelection.instanceId),
    model: model(doc),
    runtimeMode: doc.runtimeMode,
    interactionMode: doc.interactionMode,
    linkedPullRequest: doc.linkedPullRequest ?? null,
    ...threadPullRequests(doc),
    ...threadSettlement(doc),
    ...threadSnooze(doc, shell, nowMs),
    pinned: doc.pinnedAt != null,
    blockedOnThreadWait: false,
    pendingBackgroundTasks: [],
    parentThreadId: lineage(shell).parentThreadId,
    relationshipToParent: lineage(shell).relationshipToParent,
    itemCount: Number(shell.visibleItemCount ?? doc.items.length),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function threadDetail(
  deps: ThreadToolsDeps,
  doc: ThreadDoc,
  itemCount: number,
  nowMs: number,
  firstPage: boolean,
): Json {
  const shell = threadShell(doc);
  return {
    threadId: doc.id,
    projectId: doc.projectId,
    title: doc.title,
    link: threadLinkFor(deps, doc.id, doc.title),
    createdBy: doc.createdBy,
    creationSource: doc.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    activeRunId: shell.activeRunId,
    providerInstanceId: String(doc.modelSelection.instanceId),
    model: model(doc),
    runtimeMode: doc.runtimeMode,
    interactionMode: doc.interactionMode,
    linkedPullRequest: doc.linkedPullRequest ?? null,
    ...threadPullRequests(doc, firstPage),
    titleRegeneration: doc.titleRegeneration
      ? { requestId: doc.titleRegeneration.requestId, startedAt: doc.titleRegeneration.startedAt }
      : null,
    lastTitleRegeneration: doc.lastTitleRegeneration ?? null,
    branch: doc.branch,
    worktreePath: doc.worktreePath,
    parentThreadId: lineage(shell).parentThreadId,
    relationshipToParent: lineage(shell).relationshipToParent,
    runCount: doc.runs.length,
    itemCount,
    pendingRequestCount: (doc.runtimeRequests ?? []).filter((request) => request.status === "pending").length,
    archived: doc.archivedAt !== null,
    ...threadSettlement(doc),
    ...threadSnooze(doc, shell, nowMs),
    pinned: doc.pinnedAt != null,
    blockedOnThreadWait: false,
    pendingBackgroundTasks: [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function threadRun(run: RunDoc): Json {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: String(run.modelSelection.instanceId ?? run.providerInstanceId),
    model: String(run.modelSelection.model ?? ""),
    executedModel: null,
    requestedAt: run.requestedAt,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const lines = (...parts: Array<string | undefined>) => parts.filter((part) => part !== undefined).join("\n");

/** The text an agent reads for one turn item (upstream turnItemText). */
export function turnItemText(item: Json): string | null {
  switch (item.type) {
    case "notification":
      return lines(str(item.summary), str(item.detail));
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return String(item.text ?? "");
    case "proposed_plan":
      return String(item.markdown ?? "");
    case "todo_list":
      return lines(
        str(item.explanation),
        ...((item.steps as Array<{ status: string; text: string }> | undefined) ?? []).map(
          (step) => `[${step.status}] ${step.text}`,
        ),
      );
    case "user_input_request":
      return jsonText(item.questionAnswer === undefined ? item.questions : { ...(item.questionAnswer as Json), questions: item.questions });
    case "file_change":
      return lines(
        str(item.fileName),
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${Number(item.additions ?? 0)} -${Number(item.deletions ?? 0)}`,
        str(item.diffStr) ?? str(item.newStr),
      );
    case "command_execution":
      return lines(`$ ${String(item.input ?? "")}`, str(item.output));
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return lines(str(item.prompt) ?? str(item.requestKind), str(item.reason));
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return String(item.message ?? "");
    case "error":
      return String((item.failure as Json | undefined)?.message ?? "");
    case "compaction":
      return str(item.summary) ?? null;
    case "fork":
      return `Forked to thread ${String(item.targetThreadId)}.`;
    case "subagent":
      return str(item.result) ?? str(item.progress) ?? str(item.prompt) ?? null;
    case "dynamic_tool":
      return jsonText({ toolName: item.toolName, input: item.input, output: item.output });
    default:
      return str(item.text) ?? null;
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

export interface TimelineRow {
  readonly position: number;
  readonly visibility: "local" | "inherited" | "synthetic";
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
  readonly item: Json;
}

export interface TimelineInput {
  readonly row: TimelineRow;
  readonly maxChars: number;
  readonly textOffset?: number;
}

function timelineItem(input: TimelineInput): Json {
  const text = turnItemText(input.row.item);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const item = input.row.item;
  const isMessage = item.type === "user_message" || item.type === "assistant_message";
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    runId: item.runId ?? null,
    messageId: isMessage ? (item.messageId ?? null) : null,
    createdBy: isMessage ? (item.createdBy ?? (item.type === "user_message" ? "user" : "agent")) : null,
    creationSource: isMessage ? (item.creationSource ?? "web") : null,
    type: String(item.type),
    status: item.status ?? "completed",
    title: (item.title as string | null | undefined) ?? null,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: item.updatedAt ?? item.startedAt,
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(input: TimelineInput, maxBytes: number): Json {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText((input.row.item.title as string | null | undefined) ?? null);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) => title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(1, title.length - 1, (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2);
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
export function timelineItemsWithinBudget(
  envelope: Json,
  inputs: ReadonlyArray<TimelineInput>,
  newestFirst: boolean,
): { readonly items: Json[]; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - jsonBytes({ ...envelope, items: [] }),
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const items: Json[] = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += jsonBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget));
    break;
  }
  return newestFirst ? { items: items.toReversed(), start: inputs.length - items.length } : { items, start: 0 };
}

/** The thread's timeline as clients see it, positioned; `messages` keeps only the conversation. */
export function timelineRows(doc: ThreadDoc, view: "messages" | "activity"): { rows: TimelineRow[]; total: number } {
  const all = (threadProjection(doc).visibleTurnItems as unknown as TimelineRow[]).map((row) => ({
    ...row,
    sourceItemId: String(row.sourceItemId),
  }));
  const rows =
    view === "messages"
      ? all.filter((row) => row.item.type === "user_message" || row.item.type === "assistant_message")
      : all;
  return { rows, total: rows.length };
}

/** The latest run that counts: not rewound, and not a queued message held for the user. */
export function latestUnheldRun(doc: ThreadDoc): RunDoc | undefined {
  return doc.runs
    .filter((run) => run.status !== "rolled_back" && !(run.status === "queued" && run.queueHeld === true))
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .at(-1);
}
