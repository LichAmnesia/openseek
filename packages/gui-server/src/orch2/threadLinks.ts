// Pull requests and issues linked to a thread (upstream thread.pull-request.* and
// thread.issue.* commands). Links are thread state only: the client reads each pull request's
// live state through the git RPCs and syncs a snapshot back.
import type { Json, ThreadDoc } from "./store.ts";

export const LINK_COMMANDS = new Set([
  "thread.pull-request.link",
  "thread.pull-request.unlink",
  "thread.pull-request-link.sync",
  "thread.pull-request.watch",
  "thread.pull-request.sync",
  "thread.issue.link",
  "thread.issue.unlink",
]);

interface PullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

const normalize = (key: PullRequestKey): PullRequestKey => ({
  host: String(key.host).trim().toLowerCase(),
  repository: String(key.repository).trim().replace(/\.git$/i, "").toLowerCase(),
  number: Number(key.number),
});

const sameKey = (left: PullRequestKey, right: PullRequestKey) => {
  const a = normalize(left);
  const b = normalize(right);
  return a.host === b.host && a.repository === b.repository && a.number === b.number;
};

/** The key of an older single-link record, whose host only its URL names. */
function legacyKey(linked: Json): PullRequestKey | null {
  try {
    return { host: new URL(String(linked.url)).host, repository: String(linked.repository), number: Number(linked.number) };
  } catch {
    return null;
  }
}

const issueKey = (link: Json) =>
  `${String(link.tracker)}\u0000${String(link.host).trim().toLowerCase()}\u0000${String(link.scope).trim().toLowerCase()}\u0000${String(link.key).trim()}`;

/** Applies one link command; `touched` says whether the thread's activity time moves. */
export function applyLinkCommand(
  doc: ThreadDoc,
  command: Json,
  now: string,
): { error: string } | { changed: boolean; touched: boolean } {
  const links = (doc.pullRequests ?? []) as Json[];
  switch (command.type) {
    case "thread.pull-request.link": {
      const key = normalize(command as unknown as PullRequestKey);
      const existing = links.find((link) => sameKey(link as unknown as PullRequestKey, key));
      // A dismissed link comes back when someone links it again.
      if (existing && existing.source !== "stack-dismissed") return { changed: false, touched: false };
      const url = String(command.url);
      if (!existing && links.some((link) => link.source !== "stack-dismissed" && link.url === url)) {
        return { changed: false, touched: false };
      }
      const link: Json = {
        ...(existing ?? { ...key, linkedAt: now, snapshot: null, stack: null }),
        url,
        source: command.source,
        ...(command.repositoryWebUrl === undefined ? {} : { repositoryWebUrl: command.repositoryWebUrl }),
      };
      // The branch's own pull request shows while nothing is linked; a manual link keeps it.
      const branch = doc.branchPullRequest ? legacyKey(doc.branchPullRequest) : null;
      const keepsBranch =
        command.source === "manual" &&
        branch !== null &&
        !links.some((entry) => entry.source !== "stack-dismissed") &&
        !sameKey(branch, key) &&
        !links.some((entry) => sameKey(entry as unknown as PullRequestKey, branch));
      doc.pullRequests = [
        ...(keepsBranch && branch && doc.branchPullRequest
          ? [{ ...normalize(branch), url: String(doc.branchPullRequest.url), source: "manual", linkedAt: now, snapshot: null, stack: null }]
          : []),
        ...links.filter((entry) => !sameKey(entry as unknown as PullRequestKey, key)),
        link,
      ];
      dropStaleLinkedPullRequest(doc);
      return { changed: true, touched: true };
    }
    case "thread.pull-request.unlink": {
      const key = command as unknown as PullRequestKey;
      const existing = links.find((link) => sameKey(link as unknown as PullRequestKey, key));
      if (!existing) return { changed: false, touched: false };
      // Unlinking the branch's own pull request leaves a tombstone, or the branch brings it back.
      const branch = doc.branchPullRequest ? legacyKey(doc.branchPullRequest) : null;
      const tombstone = (branch !== null && sameKey(branch, key)) || existing.source === "stack" || existing.stack != null;
      doc.pullRequests = links.flatMap((link) => {
        if (link !== existing) return [link];
        if (!tombstone) return [];
        const { watch: _watch, ...rest } = link;
        return [{ ...rest, source: "stack-dismissed" }];
      });
      dropStaleLinkedPullRequest(doc);
      return { changed: true, touched: true };
    }
    case "thread.pull-request-link.sync": {
      const key = command as unknown as PullRequestKey;
      const existing = links.find((link) => sameKey(link as unknown as PullRequestKey, key));
      if (!existing) return { changed: false, touched: false };
      Object.assign(existing, normalize(key), {
        ...(command.url === undefined ? {} : { url: command.url }),
        snapshot: command.snapshot ?? null,
        stack: command.stack ?? null,
      });
      return { changed: true, touched: false };
    }
    case "thread.pull-request.watch":
      // Upstream wakes the thread's agent on CI and review events; OpenSeek does not poll yet.
      if (command.watching === true) return { error: "Watching pull requests is not available in OpenSeek yet." };
      for (const link of links) {
        if (sameKey(link as unknown as PullRequestKey, command as unknown as PullRequestKey)) delete link.watch;
      }
      return { changed: true, touched: false };
    case "thread.pull-request.sync": {
      const expected = (command.expected as Json | undefined) ?? {};
      if ((expected.branch ?? null) !== doc.branch || (expected.worktreePath ?? null) !== doc.worktreePath) {
        return { changed: false, touched: false };
      }
      doc.branchPullRequest = (command.branchPullRequest as Json | null) ?? null;
      if (command.linkedPullRequest !== undefined) doc.linkedPullRequest = command.linkedPullRequest as Json;
      return { changed: true, touched: false };
    }
    case "thread.issue.link": {
      const issues = (doc.issues ?? []) as Json[];
      if (issues.some((link) => issueKey(link) === issueKey(command))) return { changed: false, touched: false };
      doc.issues = [
        ...issues,
        {
          tracker: command.tracker,
          host: String(command.host).trim().toLowerCase(),
          scope: String(command.scope).trim(),
          key: String(command.key).trim(),
          projectId: command.projectId,
          url: command.url,
          displayKey: command.displayKey,
          title: command.title,
          source: command.source,
          linkedAt: now,
        },
      ];
      return { changed: true, touched: true };
    }
    case "thread.issue.unlink": {
      const issues = (doc.issues ?? []) as Json[];
      const kept = issues.filter((link) => issueKey(link) !== issueKey(command));
      if (kept.length === issues.length) return { changed: false, touched: false };
      doc.issues = kept;
      return { changed: true, touched: true };
    }
    default:
      return { error: `${String(command.type)} is not a link command.` };
  }
}

/** The older single linked pull request only stays while a live link still names it. */
function dropStaleLinkedPullRequest(doc: ThreadDoc): void {
  const linked = doc.linkedPullRequest ? legacyKey(doc.linkedPullRequest) : null;
  if (!linked) return;
  const live = ((doc.pullRequests ?? []) as Json[]).some(
    (link) => link.source !== "stack-dismissed" && sameKey(link as unknown as PullRequestKey, linked),
  );
  if (!live) doc.linkedPullRequest = null;
}

/** The link fields a thread's shell and projection carry. */
export function linkFields(doc: ThreadDoc): Json {
  return {
    ...(doc.pullRequests ? { pullRequests: doc.pullRequests } : {}),
    ...(doc.issues ? { issues: doc.issues } : {}),
    ...(doc.linkedPullRequest !== undefined ? { linkedPullRequest: doc.linkedPullRequest } : {}),
    ...(doc.branchPullRequest !== undefined ? { branchPullRequest: doc.branchPullRequest } : {}),
  };
}
