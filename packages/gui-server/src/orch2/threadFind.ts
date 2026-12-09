// Adapted from pingdotgg/t3code apps/server/src/orchestration-v2/ThreadFind.ts@962ed9cb (MIT). See NOTICE.
// OpenSeek holds thread items in memory, so Find counts them directly; no scan cache or
// progressive first frame (the server does not advertise `threadFindProgressive`).
import { searchableMessageSegments, searchablePlanSegments } from "@openseek-gui/shared/threadFindText";
import { countThreadSearchOccurrences } from "@openseek-gui/shared/threadSearch";
import type { Json, OrchStore } from "./store.ts";

export interface SearchThreadInput {
  readonly threadId: string;
  readonly query: string;
  readonly theme?: "dark" | "light";
  readonly skills?: ReadonlyArray<{ readonly name: string; readonly displayName?: string }>;
  readonly index?: number;
  readonly offset?: number;
  readonly start?: { readonly entryId: string; readonly occurrence: number };
}

interface FindDocument {
  readonly entryId: string;
  readonly runId: string | null;
  readonly count: number;
}

export class ThreadFindNotFound extends Error {}

function segmentsOf(item: Json, cwd: string | undefined, input: SearchThreadInput): readonly string[] {
  if (item.type === "proposed_plan") {
    return searchablePlanSegments(String(item.markdown ?? ""), cwd, input.theme);
  }
  return (
    searchableMessageSegments(
      {
        role: item.type === "user_message" ? "user" : "assistant",
        text: String(item.text ?? ""),
        streaming: item.streaming === true,
        context: item.context === undefined ? undefined : ({ version: 1, records: [] } as never),
      },
      cwd,
      (input.skills ?? []) as never,
      input.theme,
    ) ?? []
  );
}

function selectMatch(documents: readonly FindDocument[], input: SearchThreadInput) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
) {
  let startIndex = 0;
  const entries = documents.flatMap(({ entryId, runId, count }) => {
    const entry = { entryId, runId, count, startIndex };
    startIndex += count;
    return count > 0 ? [entry] : [];
  });
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  // At most 17 entries around the selected one, as the contract bounds it.
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from({ length: 17 }, (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!);
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : { entryId: selected.document.entryId, runId: selected.document.runId, occurrence: selected.occurrence },
  };
}

/** `orchestration.searchThread`: where the n-th occurrence of `query` is in the thread as clients render it. */
export function searchThread(store: OrchStore, input: SearchThreadInput) {
  const thread = store.threads.get(input.threadId);
  const project = thread ? store.projects.get(thread.projectId) : undefined;
  if (!thread || thread.deletedAt !== null || !project || project.deletedAt !== null) {
    throw new ThreadFindNotFound(`Thread ${input.threadId} was not found.`);
  }
  const cwd = thread.worktreePath ?? project.workspaceRoot ?? undefined;
  const documents = thread.items
    .filter(
      (item) => item.type === "user_message" || item.type === "assistant_message" || item.type === "proposed_plan",
    )
    .map(
      (item): FindDocument => ({
        entryId: String(item.type === "proposed_plan" ? item.id : (item.messageId ?? item.id)),
        runId: (item.runId ?? null) as string | null,
        count: segmentsOf(item, cwd, input).reduce(
          (sum, text) => sum + countThreadSearchOccurrences(text, input.query),
          0,
        ),
      }),
    );
  return resultForSelection(selectMatch(documents, input), documents, store.sequence);
}
