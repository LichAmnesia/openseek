import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { fileKind } from "../../src/rpc/handlers/github/mapping.ts";
import { createPullRequests, pullRequestDiffRoute } from "../../src/rpc/handlers/pullRequests.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "prs-"));
await git(root, ["init", "-q", "-b", "main"]);
await git(root, ["remote", "add", "origin", "https://github.com/octo/demo.git"]);
const other = mkdtempSync(join(tmpdir(), "prs-local-"));
await git(other, ["init", "-q"]);

const author = { login: "alice", name: "Alice", is_bot: false };
const PR = {
  id: "PR_node1",
  number: 7,
  title: "Add greeting",
  body: "Adds a greeting.",
  url: "https://github.com/octo/demo/pull/7",
  author,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BEHIND",
  additions: 10,
  deletions: 2,
  changedFiles: 2,
  headRefName: "feat/greet",
  headRefOid: "abc123",
  headRepository: { name: "demo" },
  headRepositoryOwner: { login: "alice" },
  baseRefName: "main",
  baseRefOid: "def456",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
  mergedAt: null,
  mergedBy: null,
  mergeCommit: null,
  closedAt: null,
  reviewRequests: [{ login: "octo" }],
  latestReviews: [{ author: { login: "bob" }, state: "APPROVED" }],
  labels: [{ name: "enhancement", color: "a2eeef", description: "New feature" }],
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/1" },
    { __typename: "StatusContext", context: "lint", state: "PENDING", targetUrl: "", description: "running" },
  ],
  reviewDecision: "REVIEW_REQUIRED",
  autoMergeRequest: null,
  maintainerCanModify: true,
  isCrossRepository: false,
};
const ACTIVITY = {
  data: {
    viewer: { login: "octo" },
    repository: {
      pullRequest: {
        id: "PR_node1",
        reactionGroups: [{ content: "HEART", viewerHasReacted: true, reactors: { totalCount: 2, nodes: [{ login: "octo" }, { login: "bob" }] } }],
        comments: { totalCount: 1, nodes: [{ id: "IC_1", author, body: "Looks good", createdAt: "2026-12-01T01:00:00Z", lastEditedAt: null, url: "u", viewerCanUpdate: false, reactionGroups: [] }] },
        reviews: { nodes: [{ id: "R_1", author: { login: "bob" }, body: "", state: "APPROVED", submittedAt: "2026-12-01T02:00:00Z", url: "r", viewerCanUpdate: false }] },
        reviewThreads: {
          totalCount: 1,
          nodes: [{ id: "T_1", path: "a.py", line: 3, diffSide: "RIGHT", isResolved: false, isOutdated: false, viewerCanResolve: true,
            comments: { totalCount: 1, nodes: [{ id: "RC_1", author: { login: "bob" }, body: "nit", createdAt: "2026-12-01T03:00:00Z", lastEditedAt: null, url: "c", viewerCanUpdate: false, pullRequestReview: { url: "r" }, reactionGroups: [] }] } }],
        },
        commits: { nodes: [{ commit: { oid: "abc123", messageHeadline: "Add greeting", committedDate: "2026-12-01T00:00:00Z", additions: 10, deletions: 2, changedFilesIfAvailable: 2, authors: { nodes: [{ name: "Alice", user: { login: "alice", avatarUrl: "x" } }] } } }] },
      },
    },
  },
};
const FILES = { data: { repository: { pullRequest: { files: { totalCount: 2, nodes: [
  { path: "a.py", additions: 8, deletions: 2, viewerViewedState: "VIEWED" },
  { path: "tests/test_a.py", additions: 2, deletions: 0, viewerViewedState: "UNVIEWED" },
] } } } } };

const calls: Array<{ args: string[]; input?: string }> = [];
const fakeGh = async (_cwd: string, args: readonly string[], input?: string) => {
  calls.push({ args: [...args], ...(input !== undefined ? { input } : {}) });
  const a = args.join(" ");
  const ok = (value: unknown) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  if (a === "api user --jq .login") return ok("octo\n");
  if (a.startsWith("pr list")) return ok([{ ...PR, reviewRequests: [{ login: "octo" }] }]);
  if (a.startsWith("pr view")) return ok(PR);
  if (a.startsWith("repo view")) return ok({ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false, visibility: "PUBLIC" });
  if (a.startsWith("label list")) return ok([{ name: "enhancement", color: "a2eeef", description: "" }, { name: "bug", color: "d73a4a", description: "Broken" }]);
  if (a.startsWith("api graphql")) {
    if (a.includes("reviewThreads")) return ok(ACTIVITY);
    if (a.includes("files(first:100)")) return ok(FILES);
    if (a.includes("assignableUsers")) return ok({ data: { repository: { assignableUsers: { totalCount: 2, nodes: [{ login: "alice" }, { login: "octo", name: "Octo" }] } } } });
    return ok({ data: {} });
  }
  if (a.startsWith("pr diff")) return ok("diff --git a/a.py b/a.py\n+x\ndiff --git a/b.py b/b.py\n+y\n");
  if (a.startsWith("pr merge") || a.startsWith("pr comment") || a.startsWith("pr edit") || a.startsWith("api -X")) return ok("");
  return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
};

const projects = [
  { id: "p-gh", title: "Demo", workspaceRoot: root },
  { id: "p-local", title: "Local", workspaceRoot: other },
];
const prs = createPullRequests({
  projects: () => projects,
  threads: () => [{ id: "t1", projectId: "p-gh", title: "Greeting work", branch: "feat/greet", archivedAt: null, deletedAt: null }],
  gh: fakeGh,
  cacheMs: 60_000,
  reviewGuide: {
    complete: async () =>
      'Sure: {"stops":[{"title":"Greeting","summary":"Adds it","attention":{"kind":"risk","note":"No tests"},' +
      '"excerpts":[{"path":"a.py","side":"new","start":3,"end":1,"caption":"core"},{"path":"","start":1}],' +
      '"files":[{"path":"a.py"}],"notes":[{"path":"a.py","line":2,"title":"Name","body":"ok"}],"questions":["Why now?",""]},{"summary":"no title"}]}',
    modelSelection: { instanceId: "openseek", model: "default" },
  },
});
const info = { environmentId: "env-prs", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: prs.handlers, routes: pullRequestDiffRoute(prs) });
const call = rpc(server.port!);
afterAll(() => server.stop(true));
const ref = { projectId: "p-gh", repository: "octo/demo", number: 7 };

describe("GitHub pull requests through gh", () => {
  test("list covers only GitHub projects and decodes", async () => {
    const result: any = await call.value((c) => c("pullRequests.list", { state: "open", involvement: "reviewing", filters: { labels: [["enhancement"]], draft: "hide" } }));
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0];
    expect(entry.viewerReviewRequested).toBe(true);
    expect(entry.checksState).toBe("pending");
    expect(entry.labels[0].color).toBe("#a2eeef");
    expect(result.viewers["github.com"]).toBe("octo");
    expect(result.providers[0].projectIds).toEqual(["p-gh"]);
    const listCall = calls.find((c) => c.args[0] === "pr" && c.args[1] === "list")!;
    expect(listCall.args).toContain("-R");
    expect(listCall.args.join(" ")).toContain('review-requested:@me draft:false label:"enhancement"');
  });

  test("detail, summary, checks, activity, files and breakdown", async () => {
    const detail: any = await call.value((c) => c("pullRequests.detail", ref));
    expect(detail.baseComparison).toBe("behind");
    expect(detail.mergeCapabilities).toEqual({ merge: true, squash: true, rebase: false });
    expect(detail.reviewers.map((r: any) => r.login)).toEqual(["octo", "bob"]);
    expect(detail.headRepositoryNameWithOwner).toBe("alice/demo");
    const summary: any = await call.value((c) => c("pullRequests.summary", ref));
    expect(summary.reviewDecision).toBe("review-required");
    const checks: any = await call.value((c) => c("pullRequests.checks", ref));
    expect(checks.checks.map((c: any) => c.status)).toEqual(["success", "pending"]);
    const activity: any = await call.value((c) => c("pullRequests.activity", ref));
    expect(activity.comments.map((c: any) => c.kind)).toEqual(["issue-comment", "review"]);
    expect(activity.reviewThreads[0].comments[0].body).toBe("nit");
    expect(activity.reactions[0]).toMatchObject({ content: "heart", count: 2, viewerHasReacted: true });
    expect(activity.commits[0].authors[0].login).toBe("alice");
    const viewed: any = await call.value((c) => c("pullRequests.filesViewed", ref));
    expect(viewed.files).toEqual([{ path: "a.py", state: "viewed" }]);
    const breakdown: any = await call.value((c) => c("pullRequests.changeBreakdown", ref));
    expect(breakdown.tests).toEqual({ additions: 2, deletions: 0 });
    const linked: any = await call.value((c) => c("pullRequests.linkedThreads", ref));
    expect(linked.threads.map((t: any) => t.id)).toEqual(["t1"]);
    const labels: any = await call.value((c) => c("pullRequests.labelCandidates", ref));
    expect(labels.candidates.find((l: any) => l.name === "enhancement").isApplied).toBe(true);
    const reviewers: any = await call.value((c) => c("pullRequests.reviewerCandidates", ref));
    expect(reviewers.candidates.map((r: any) => [r.login, r.isRequested])).toEqual([["octo", true]]);
  });

  test("actions, comments and reviews call gh and bump the refresh revision", async () => {
    const before: any = await call.value((c) => c("pullRequests.subscribeRefreshes", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map((a) => Array.from(a as Iterable<unknown>)[0])));
    await call.value((c) => c("pullRequests.runAction", { ...ref, action: "merge", mergeMethod: "squash", expectedHeadSha: "abc123" }));
    expect(calls.at(-1)!.args).toEqual(["pr", "merge", "7", "-R", "octo/demo", "--squash", "--match-head-commit", "abc123"]);
    await call.value((c) => c("pullRequests.comment", { ...ref, body: "Thanks!" }));
    expect(calls.at(-1)!.input).toBe("Thanks!");
    await call.value((c) =>
      c("pullRequests.submitReview", {
        ...ref,
        verdict: "request-changes",
        body: "See notes",
        comments: [{ path: "a.py", position: { kind: "added", newLine: 4 }, startPosition: { kind: "added", newLine: 2 }, body: "why?" }],
      }),
    );
    const review = JSON.parse(calls.at(-1)!.input!);
    expect(review.event).toBe("REQUEST_CHANGES");
    expect(review.comments[0]).toEqual({ path: "a.py", body: "why?", line: 4, side: "RIGHT", start_line: 2, start_side: "RIGHT" });
    const after: any = await call.value((c) => c("pullRequests.subscribeRefreshes", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map((a) => Array.from(a as Iterable<unknown>)[0])));
    expect(after).toBeGreaterThan(before);
  });

  test("diff over HTTP, whole and for one file", async () => {
    const whole: any = await (await fetch(`http://127.0.0.1:${server.port}/api/pull-requests/diff`, { method: "POST", body: JSON.stringify(ref) })).json();
    expect(whole.patch).toContain("b.py");
    const one: any = await (
      await fetch(`http://127.0.0.1:${server.port}/api/pull-requests/diff`, { method: "POST", body: JSON.stringify({ ...ref, path: "b.py" }) })
    ).json();
    expect(one.patch).toBe("diff --git a/b.py b/b.py\n+y\n");
  });

  test("review guide runs in the background and lands for the head", async () => {
    const started: any = await call.value((c) => c("pullRequests.generateReviewGuide", ref));
    expect(started.run?._tag ?? null).not.toBe("Failed");
    let result: any = started;
    for (let i = 0; i < 50 && !result.guide; i++) {
      await Bun.sleep(10);
      result = await call.value((c) => c("pullRequests.reviewGuide", ref));
    }
    expect(result.currentHeadSha).toBe("abc123");
    expect(result.guide.headSha).toBe("abc123");
    expect(result.guide.stops).toHaveLength(1);
    expect(result.guide.stops[0].excerpts).toEqual([{ path: "a.py", side: "new", start: 1, end: 3, caption: "core" }]);
    expect(result.guide.stops[0].questions).toEqual(["Why now?"]);
  });

  test("file kinds", () => {
    expect(fileKind("src/a.test.ts")).toBe("tests");
    expect(fileKind("bun.lock")).toBe("generated");
    expect(fileKind("docs/x.md")).toBe("docs");
    expect(fileKind("src/__mocks__/x.ts")).toBe("mocks");
    expect(fileKind("src/a.ts")).toBe("code");
  });
});
