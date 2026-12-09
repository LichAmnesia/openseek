// Helpers shared by the pull request and issue toolkits (upstream apps/server/src/mcp/toolkits/
// pullRequests/handlers.ts @962ed9cb): the thread and project views the tools read, repository
// lookup through git, cursors, conversation paging, and where review comments land in a patch.
import { McpToolError } from "../server.ts";

/** Runs `git` or `gh` in a folder; stdin is `input` when given. */
export type CommandRun = (
  cwd: string,
  args: readonly string[],
  input?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

type Json = Record<string, unknown>;

/** What the toolkits read of a thread (an orch2 ThreadDoc fits). */
export interface ToolkitThread {
  readonly id: string;
  readonly projectId: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly deletedAt: string | null;
  readonly runtimeMode?: string;
  // biome-ignore lint/suspicious/noExplicitAny: link records are untyped thread state.
  readonly pullRequests?: ReadonlyArray<Record<string, any>>;
  // biome-ignore lint/suspicious/noExplicitAny: link records are untyped thread state.
  readonly issues?: ReadonlyArray<Record<string, any>>;
  // biome-ignore lint/suspicious/noExplicitAny: link records are untyped thread state.
  readonly branchPullRequest?: Record<string, any> | null;
  readonly lineage?: { readonly relationshipToParent: string };
}

export interface ToolkitProject {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

export const GITHUB_HOST = "github.com";

export const errorMessage = (cause: unknown): string => {
  if (cause && typeof cause === "object") {
    const { message, detail, reason, _tag } = cause as Json;
    if (typeof detail === "string" && detail !== "") return detail;
    if (typeof message === "string" && message !== "") return message;
    if (typeof reason === "string" && reason !== "") return reason;
    if (typeof _tag === "string") return _tag;
  }
  return String(cause);
};

/** The GitHub owner/repo of each project's origin, read once per workspace. */
export function githubRepositories(git: CommandRun) {
  const byRoot = new Map<string, Promise<string | null>>();
  return (project: ToolkitProject): Promise<string | null> => {
    let pending = byRoot.get(project.workspaceRoot);
    if (!pending) {
      pending = git(project.workspaceRoot, ["remote", "get-url", "origin"]).then(
        (result) => {
          const url = result.stdout
            .trim()
            .replace(/\.git$/, "")
            .replace(/\/+$/, "");
          const match = /github\.com[/:]([^/]+\/[^/]+)$/.exec(url);
          return result.code === 0 && match ? match[1]! : null;
        },
        () => null,
      );
      byRoot.set(project.workspaceRoot, pending);
    }
    return pending;
  };
}

export const sameRepository = (left: string, right: string) =>
  left
    .trim()
    .replace(/\.git$/i, "")
    .toLowerCase() ===
  right
    .trim()
    .replace(/\.git$/i, "")
    .toLowerCase();

export function requireThreadOf(
  lookup: (threadId: string) => ToolkitThread | undefined,
  threadId: string,
): ToolkitThread {
  const thread = lookup(threadId);
  if (!thread || thread.deletedAt !== null) {
    throw new McpToolError(`Thread ${threadId} was not found.`);
  }
  return thread;
}

export const commandId = (tag: string, threadId: string) =>
  `server:${tag}:${threadId}:${crypto.randomUUID()}`;

export const encodeCursor = (value: unknown) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

export function decodeCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

// ---- conversation pages (upstream conversationPage) ----

/** Keeps one conversation page near the size of a capped CI log. */
const CONVERSATION_PAGE_CHARS = 32_000;

export interface ConversationActivity {
  readonly reviewThreads: ReadonlyArray<Json & { readonly isResolved: boolean }>;
  readonly comments: ReadonlyArray<Json>;
}

export function conversationPage(
  activity: ConversationActivity,
  start: { readonly threads: number | null; readonly comments: number | null },
  includeResolved: boolean,
) {
  // Offsets index the unfiltered lists, whose order resolving a thread does not change.
  const { reviewThreads, comments } = activity;
  const pageThreads: Array<ConversationActivity["reviewThreads"][number]> = [];
  const pageComments: Array<Json> = [];
  let size = 0;
  let thread = start.threads === null ? null : Math.min(start.threads, reviewThreads.length);
  let comment = start.comments === null ? null : Math.min(start.comments, comments.length);
  const fits = (item: unknown) => {
    const next = size + JSON.stringify(item).length;
    if (next > CONVERSATION_PAGE_CHARS && pageThreads.length + pageComments.length > 0) {
      return false;
    }
    size = next;
    return true;
  };
  // Review threads come first: they hold the feedback an agent acts on.
  while (thread !== null && thread < reviewThreads.length) {
    const next = reviewThreads[thread]!;
    if (includeResolved || !next.isResolved) {
      if (!fits(next)) break;
      pageThreads.push(next);
    }
    thread += 1;
  }
  const threadsDone = thread === null || thread === reviewThreads.length;
  if (threadsDone) {
    while (comment !== null && comment < comments.length && fits(comments[comment])) {
      pageComments.push(comments[comment++]!);
    }
  }
  const done = threadsDone && (comment === null || comment === comments.length);
  return {
    threads: pageThreads,
    comments: pageComments,
    next: done ? null : { threads: thread, comments: comment, includeResolved },
  };
}

// ---- diff pages ----

const DIFF_PAGE_CHARS = 60_000;

/** One page of a patch from `offset`, cut at a file boundary when one is in range. */
export function diffPage(patch: string, offset: number) {
  const rest = patch.slice(offset);
  if (rest.length <= DIFF_PAGE_CHARS) return { patch: rest, nextOffset: null };
  const fileCut = rest.lastIndexOf("\ndiff --git ", DIFF_PAGE_CHARS);
  const lineCut = rest.lastIndexOf("\n", DIFF_PAGE_CHARS);
  const cut = fileCut > 0 ? fileCut + 1 : lineCut > 0 ? lineCut + 1 : DIFF_PAGE_CHARS;
  return { patch: rest.slice(0, cut), nextOffset: offset + cut };
}

// ---- review comment positions ----

export interface PatchLine {
  readonly kind: "added" | "deleted" | "context";
  readonly oldLine?: number;
  readonly newLine?: number;
}

/** Each file's commentable lines by side, keyed by both its old and new path. */
export function patchLines(patch: string) {
  const files = new Map<string, { old: Map<number, PatchLine>; new: Map<number, PatchLine> }>();
  let current: { old: Map<number, PatchLine>; new: Map<number, PatchLine> } | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const name = (raw: string) => raw.replace(/^"|"$/g, "").replace(/^[ab]\//, "");
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = { old: new Map(), new: new Map() };
      inHunk = false;
      const match = /^diff --git (\S+) (\S+)$/.exec(line);
      if (match) {
        files.set(name(match[1]!), current);
        files.set(name(match[2]!), current);
      }
      continue;
    }
    if (!current) continue;
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      const path = line.slice(4).trim();
      if (path !== "/dev/null") files.set(name(path), current);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      current.new.set(newLine, { kind: "added", newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      current.old.set(oldLine, { kind: "deleted", oldLine });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      const entry: PatchLine = { kind: "context", oldLine, newLine };
      current.old.set(oldLine, entry);
      current.new.set(newLine, entry);
      oldLine += 1;
      newLine += 1;
    }
  }
  return files;
}

/** The position OpenSeek's pullRequests.submitReview reads, or null when the line is not shown. */
export function reviewPosition(
  files: ReturnType<typeof patchLines>,
  path: string,
  line: number,
  side: "new" | "old",
) {
  const entry = files.get(path)?.[side].get(line);
  if (!entry) return null;
  return { ...entry, side: side === "new" ? "right" : "left" };
}

/** A full or abbreviated SHA naming the same commit. */
export const isHeadSha = (actual: string, expected: string) => {
  const a = actual.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  return e.length >= 7 && a.startsWith(e);
};
