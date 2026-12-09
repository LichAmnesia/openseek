// Adapted from pingdotgg/t3code apps/server/src/orchestration-v2/ThreadSearch.ts@962ed9cb (MIT). See NOTICE.
// OpenSeek keeps threads in memory, so the message search scans them instead of an FTS index.
import {
  foldSearchQuery,
  messageMatcher,
  rankMessageMatches,
  type ThreadSearchSubject,
} from "@openseek-gui/shared/paletteSearch";
import type { OrchStore, ThreadDoc } from "./store.ts";

const SNIPPET_LENGTH = 240;
const SNIPPET_LEAD = 24;
const SNIPPET_MARKS = /`+|\*\*|\n[^\S\n]*\n/g;
const snippetGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
// Marks, joiners, presentation selectors and skin tones draw on the character before them.
const ATTACHED = /^[\p{Mark}\p{Emoji_Modifier}\u200d]/u;

// ASCII, the Katakana block, and basic Han break between one another, except for CRLF.
const isSimpleGrapheme = (code: number) =>
  code < 0x80 || (code >= 0x30a0 && code <= 0x30ff) || (code >= 0x4e00 && code <= 0x9fff);

function hasSimpleGraphemesAround(text: string, index: number): boolean {
  return isSimpleGrapheme(text.charCodeAt(index - 1)) && isSimpleGrapheme(text.charCodeAt(index));
}

/**
 * `text` from `start` to `end` without the bold and code marks a thread hides. Stars that are
 * not a bold pair stay: inside a code span, with a space on the wrong side, or unpaired.
 * Marks pair over the whole paragraphs around the range, because the excerpt can hold only
 * one end of a span.
 */
function sliceWithoutMarks(text: string, start: number, end: number): string {
  // A missed blank line only widens the context; the scan below finds every paragraph break.
  const from = Math.max(0, text.lastIndexOf("\n\n", start), text.lastIndexOf("\n\r\n", start));
  const breaks = [text.indexOf("\n\n", end - 1), text.indexOf("\n\r\n", end - 1)];
  const to = Math.max(end, Math.min(text.length, ...breaks.filter((index) => index !== -1)));
  const context = text.slice(from, to);
  const marks = Array.from(context.matchAll(SNIPPET_MARKS), (found) => ({
    at: found.index,
    mark: found[0],
  }));
  const codeClosers = new Map<number, number>();
  const laterRuns = new Map<string, number>();
  for (let index = marks.length - 1; index >= 0; index--) {
    const mark = marks[index]!.mark;
    if (mark.startsWith("\n")) {
      laterRuns.clear();
    } else if (mark.startsWith("`")) {
      const closer = laterRuns.get(mark);
      if (closer !== undefined) codeClosers.set(index, closer);
      laterRuns.set(mark, index);
    }
  }
  const hidden = new Set<number>();
  let opener: number | undefined;
  for (let index = 0; index < marks.length; index++) {
    const { at, mark } = marks[index]!;
    if (mark.startsWith("\n")) {
      opener = undefined;
    } else if (mark.startsWith("`")) {
      hidden.add(index);
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.add(closer);
        index = closer;
      }
    } else if (opener !== undefined && /\S/.test(context[at - 1] ?? " ")) {
      hidden.add(opener).add(index);
      opener = undefined;
    } else if (/\S/.test(context[at + 2] ?? " ")) {
      opener = index;
    }
  }
  const last = end - from;
  let cursor = start - from;
  let shown = "";
  for (const index of Array.from(hidden).sort((a, b) => a - b)) {
    const { at, mark } = marks[index]!;
    if (at >= last) break;
    if (at + mark.length <= cursor) continue;
    shown += context.slice(cursor, Math.max(cursor, at));
    cursor = at + mark.length;
  }
  return shown + context.slice(cursor, last);
}

/**
 * Up to 240 characters starting a few words before the match at `matchStart`,
 * whitespace collapsed, with ellipses where the text was cut. The client finds
 * the highlights again in the result.
 */
export function buildSearchSnippet(text: string, matchStart: number): string {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  // Cut between characters, not inside an emoji's surrogate pair or before a detached mark.
  while (
    start < matchStart &&
    (isLowSurrogate(text.charCodeAt(start)) || ATTACHED.test(text.slice(start, start + 2)))
  )
    start++;
  if (start > 0 && start < text.length && !hasSimpleGraphemesAround(text, start)) {
    // Start at a pair that resets flag pairing. Starting at LF also resets it.
    let segmentStart = start;
    while (segmentStart > 0 && !hasSimpleGraphemesAround(text, segmentStart)) {
      segmentStart--;
    }
    const segmentEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
    const grapheme = snippetGraphemes
      .segment(text.slice(segmentStart, segmentEnd))
      .containing(start - segmentStart);
    if (grapheme && grapheme.index < start - segmentStart) {
      const graphemeStart = segmentStart + grapheme.index;
      const afterGrapheme = graphemeStart + grapheme.segment.length;
      if (afterGrapheme <= matchStart) {
        start = afterGrapheme;
      } else if (matchStart - graphemeStart <= SNIPPET_LEAD) {
        start = graphemeStart;
      }
    }
  }
  // Collapsing whitespace shortens the text, so read more of it.
  let rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  if (rawEnd < text.length) {
    if (text[rawEnd - 1] === "\r" && text[rawEnd] === "\n") {
      rawEnd++;
    } else if (!hasSimpleGraphemesAround(text, rawEnd)) {
      const lastRaw = snippetGraphemes
        .segment(text.slice(start, rawEnd + SNIPPET_LENGTH))
        .containing(rawEnd - start - 1);
      if (lastRaw) rawEnd = start + lastRaw.index + lastRaw.segment.length;
    }
  }
  const shown = sliceWithoutMarks(text, start, rawEnd).replace(/\s+/g, " ").trim();
  // Stop between grapheme clusters: half a flag or a joined emoji draws as another character.
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (end < shown.length && !hasSimpleGraphemesAround(shown, end)) {
    end = snippetGraphemes.segment(shown).containing(end)?.index ?? end;
  }
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}


/** A markdown link or image, whose text group (2) is what the thread shows. */
export const MARKDOWN_LINK =
  /(!?\[)((?:[^[\]\n]|\[[^[\]\n]*\])*)(\]\((?:<(?:\\.|[^<>\\\n])*>|(?:\\\S|[^()\s\\]|\([^()\s]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\((?:\\.|[^()\\\n])*\)))?[ \t]*\))/g;

export interface SearchThreadsInput {
  readonly query: string;
  readonly limit?: number;
  readonly projectIds?: ReadonlyArray<string>;
  readonly titlesOnly?: boolean;
}

export interface ThreadSearchMatch {
  readonly threadId: string;
  readonly projectId: string;
  readonly messageId: string;
  readonly source: "user" | "assistant";
  readonly snippet: string;
  readonly messageCreatedAt: string | null;
  readonly quality: number;
  readonly hits: number;
}

interface Hit {
  readonly thread: ThreadDoc;
  readonly messageId: string;
  readonly source: "user" | "assistant";
  readonly messageCreatedAt: string | null;
  /** The message as it reads, links as their text. */
  readonly text: string;
  readonly quality: number;
  readonly offset: number;
}

const newer = (left: Hit, right: Hit) =>
  (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? "");
// One message per thread: the best word match, then what the user wrote, then the newest.
const compareHits = (left: Hit, right: Hit) =>
  right.quality - left.quality ||
  Number(left.source !== "user") - Number(right.source !== "user") ||
  newer(left, right);

/** When the user last wrote in the thread, as the clients rank recency. */
function latestUserMessageAt(thread: ThreadDoc): string | null {
  let latest: string | null = null;
  for (const item of thread.items) {
    if (item.type !== "user_message" || (item.createdBy ?? "user") !== "user") continue;
    const at = String(item.updatedAt ?? item.startedAt ?? "");
    if (at && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

function subjectOf(thread: ThreadDoc): ThreadSearchSubject {
  const latest = latestUserMessageAt(thread);
  const opens = ((thread as { opens?: unknown }).opens ?? null) as ThreadSearchSubject["opens"];
  return {
    title: "",
    activityAt: Date.parse(latest ?? thread.createdAt),
    opens,
    untouchedAutomated:
      latest === null && opens === null && thread.createdBy !== "user" && thread.createdBy !== undefined,
    settled: thread.settledOverride === "settled",
    pinned: thread.pinnedAt !== null,
  };
}

/** `orchestration.searchThreads`: the threads whose messages match, best first, one row each. */
export function searchThreads(store: OrchStore, input: SearchThreadsInput, now = Date.now()) {
  if (input.titlesOnly === true) return { matches: [] as ThreadSearchMatch[] };
  const matchMessage = messageMatcher(input.query);
  const projectIds = input.projectIds ? new Set(input.projectIds) : null;
  const best = new Map<string, Hit>();
  // Matching messages per thread at its best quality, so a thread that keeps using the word
  // ranks above a passing mention.
  const hitCounts = new Map<string, number>();
  for (const thread of store.threads.values()) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (projectIds !== null && !projectIds.has(thread.projectId)) continue;
    const project = store.projects.get(thread.projectId);
    if (project === undefined || project.deletedAt !== null) continue;
    for (const item of thread.items) {
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      const raw = typeof item.text === "string" ? item.text : "";
      if (raw.length === 0) continue;
      const text = raw.replace(MARKDOWN_LINK, "$2");
      const match = matchMessage(text);
      if (match === null) continue;
      const hit: Hit = {
        thread,
        messageId: String(item.messageId ?? item.id),
        source: item.type === "user_message" ? "user" : "assistant",
        messageCreatedAt: (item.startedAt ?? item.updatedAt ?? null) as string | null,
        text,
        quality: match.quality,
        offset: match.offset,
      };
      const current = best.get(thread.id);
      if (current === undefined || hit.quality > current.quality) hitCounts.set(thread.id, 1);
      else if (hit.quality === current.quality) hitCounts.set(thread.id, (hitCounts.get(thread.id) ?? 1) + 1);
      if (current === undefined || compareHits(hit, current) < 0) best.set(thread.id, hit);
    }
  }
  const hits = (threadId: string) => hitCounts.get(threadId) ?? 1;
  const ranked = rankMessageMatches(
    [...best.values()].map((hit) => ({ ...hit, hits: hits(hit.thread.id) })),
    (hit) => subjectOf(hit.thread),
    foldSearchQuery(input.query),
    now,
  );
  return {
    matches: ranked.slice(0, input.limit ?? 50).map(
      (hit): ThreadSearchMatch => ({
        threadId: hit.thread.id,
        projectId: hit.thread.projectId,
        messageId: hit.messageId,
        source: hit.source,
        snippet: buildSearchSnippet(hit.text, hit.offset),
        messageCreatedAt: hit.messageCreatedAt,
        quality: hit.quality,
        hits: hits(hit.thread.id),
      }),
    ),
  };
}
