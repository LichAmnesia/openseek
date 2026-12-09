import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { closeReasonFor, parseIssueTemplate, searchQuery } from "../../src/rpc/handlers/github/issueMapping.ts";
import { createIssues } from "../../src/rpc/handlers/issues.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "issues-"));
await git(root, ["init", "-q", "-b", "main"]);
await git(root, ["remote", "add", "origin", "git@github.com:octo/demo.git"]);
mkdirSync(join(root, ".github", "ISSUE_TEMPLATE"), { recursive: true });
writeFileSync(
  join(root, ".github", "ISSUE_TEMPLATE", "bug.md"),
  "---\nname: Bug report\nabout: Something broke\ntitle: '[bug] '\nlabels: bug, triage\nassignees: ''\n---\n\n## Steps\n",
);
writeFileSync(join(root, ".github", "ISSUE_TEMPLATE", "config.yml"), "blank_issues_enabled: false\n");
const other = mkdtempSync(join(tmpdir(), "issues-local-"));
await git(other, ["init", "-q"]);

const alice = { login: "alice", name: "Alice", avatarUrl: "https://a" };
const ISSUE = {
  id: "I_1",
  number: 12,
  title: "Crash on start",
  url: "https://github.com/octo/demo/issues/12",
  state: "CLOSED",
  stateReason: "NOT_PLANNED",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-03T00:00:00Z",
  closedAt: "2026-12-03T00:00:00Z",
  author: alice,
  assignees: { nodes: [{ login: "octo" }] },
  labels: { nodes: [{ name: "bug", color: "d73a4a", description: "Broken" }] },
  comments: { totalCount: 3 },
  repository: { nameWithOwner: "octo/demo" },
};
const DETAIL = {
  data: {
    viewer: { login: "octo" },
    repository: {
      viewerPermission: "WRITE",
      issue: {
        ...ISSUE,
        body: "It crashes.",
        viewerCanUpdate: true,
        reactionGroups: [{ content: "THUMBS_UP", viewerHasReacted: false, reactors: { totalCount: 1, nodes: [{ login: "bob" }] } }],
        thread: {
          pageInfo: { hasPreviousPage: true, startCursor: "C2" },
          nodes: [{ id: "IC_2", body: "Same here", createdAt: "2026-12-02T00:00:00Z", url: "c2", author: { login: "bob" }, reactionGroups: [] }],
        },
        closedByPullRequestsReferences: { nodes: [{ number: 13, title: "Fix crash", url: "p13", state: "MERGED", isDraft: false, repository: { nameWithOwner: "octo/demo" } }] },
        timelineItems: {
          nodes: [
            { __typename: "LabeledEvent", id: "E1", createdAt: "2026-12-01T01:00:00Z", actor: alice, label: { name: "bug" } },
            { __typename: "ClosedEvent", id: "E2", createdAt: "2026-12-03T00:00:00Z", actor: { login: "octo" }, stateReason: "NOT_PLANNED" },
            { __typename: "CrossReferencedEvent", id: "E3", createdAt: "2026-12-02T00:00:00Z", actor: alice, source: { __typename: "PullRequest", number: 13, url: "p13", repository: { nameWithOwner: "octo/demo" } } },
            { __typename: "SomethingElse", id: "E4", createdAt: "2026-12-02T00:00:00Z" },
          ],
        },
      },
    },
  },
};

const calls: Array<{ args: string[]; input?: string }> = [];
const fakeGh = async (_cwd: string, args: readonly string[], input?: string) => {
  calls.push({ args: [...args], ...(input !== undefined ? { input } : {}) });
  const a = args.join(" ");
  const ok = (value: unknown) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  if (a === "api user --jq .login") return ok("octo\n");
  if (a.startsWith("api graphql")) {
    if (a.includes("search(")) return ok({ data: { search: { pageInfo: { hasNextPage: true, endCursor: "NEXT" }, nodes: [ISSUE, {}] } } });
    if (a.includes("before:$before")) return ok({ data: { repository: { issue: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [{ id: "IC_1", body: "First", createdAt: "2026-12-01T00:00:00Z", url: null, author: alice }] } } } } });
    if (a.includes("timelineItems")) return ok(DETAIL);
    if (a.includes("issue(number:$number){id}")) return ok({ data: { repository: { issue: { id: "I_1" } } } });
    return ok({ data: {} });
  }
  if (a.startsWith("label list")) return ok([{ name: "bug", color: "d73a4a", description: "" }]);
  if (a.startsWith("api repos/octo/demo/assignees")) return ok([{ login: "octo", avatar_url: "x" }, { login: "alice" }]);
  if (a.startsWith("issue create")) return ok("https://github.com/octo/demo/issues/99\n");
  if (a.startsWith("issue comment") || a.startsWith("issue edit")) return ok("");
  return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
};

const projects = [
  { id: "p-gh", title: "Demo", workspaceRoot: root },
  { id: "p-local", title: "Local", workspaceRoot: other },
];
const issues = createIssues({ projects: () => projects, gh: fakeGh, cacheMs: 60_000 });
const info = { environmentId: "env-issues", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: issues.handlers });
const call = rpc(server.port!);
afterAll(() => server.stop(true));
const ref = { projectId: "p-gh", tracker: "github", host: "github.com", scope: "octo/demo", key: "12" };

describe("GitHub issues through gh", () => {
  test("list covers GitHub projects with cursors and decodes", async () => {
    const result: any = await call.value((c) => c("issues.list", { state: "all", involvement: "assigned", labels: ["bug"], query: "crash" }));
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ key: "12", displayKey: "#12", projectId: "p-gh", commentCount: 3 });
    expect(result.entries[0].state).toMatchObject({ category: "closed", name: "Not planned" });
    expect(result.entries[0].labels[0].color).toBe("#d73a4a");
    expect(result.viewers["github.com"]).toBe("octo");
    expect(result.trackers[0]).toMatchObject({ tracker: "github", projectCount: 1, configured: true });
    expect(result.nextCursors).toEqual({ "github.com octo/demo": "NEXT" });
    const q = calls.find((c) => c.args.join(" ").includes("search("))!.args.find((x) => x.startsWith("q="))!;
    expect(q).toBe('q=repo:octo/demo is:issue assignee:@me label:"bug" sort:updated-desc crash');
  });

  test("detail carries comments, events, linked pull requests and permissions", async () => {
    const detail: any = await call.value((c) => c("issues.detail", ref));
    expect(detail.writable).toBe(true);
    expect(detail.viewer).toBe("octo");
    expect(detail.viewerPermissions).toEqual({ setState: true, comment: true, edit: true, labels: true, assignees: true });
    expect(detail.states.map((s: any) => s.name)).toEqual(["Open", "Completed", "Not planned", "Duplicate"]);
    expect(detail.comments[0].body).toBe("Same here");
    expect(detail.commentsCursor).toBe("C2");
    expect(detail.events.map((e: any) => e.kind)).toEqual(["labeled", "closed", "referenced"]);
    expect(detail.events[2].reference).toMatchObject({ kind: "pull-request", number: 13 });
    expect(detail.linkedPullRequests[0]).toMatchObject({ number: 13, state: "merged", closesIssue: true });
    expect(detail.reactions[0]).toMatchObject({ content: "thumbs-up", count: 1 });
    const page: any = await call.value((c) => c("issues.comments", { ...ref, cursor: "C2" }));
    expect(page.comments[0].body).toBe("First");
    expect(page.nextCursor).toBeNull();
  });

  test("templates, candidates and writes", async () => {
    const templates: any = await call.value((c) => c("issues.templates", { projectId: "p-gh", tracker: "github", scope: "octo/demo" }));
    expect(templates.blankIssuesEnabled).toBe(false);
    expect(templates.templates[0]).toMatchObject({ name: "Bug report", title: "[bug] ", labels: ["bug", "triage"], assignees: [] });
    const candidates: any = await call.value((c) => c("issues.candidates", { projectId: "p-gh", tracker: "github", scope: "octo/demo", query: "ali" }));
    expect(candidates.labels[0].name).toBe("bug");
    expect(candidates.assignees.map((a: any) => a.login)).toEqual(["alice"]);

    const created: any = await call.value((c) =>
      c("issues.create", { projectId: "p-gh", tracker: "github", scope: "octo/demo", title: "New", body: "Body", labels: ["bug"], assignees: [] }),
    );
    expect(created).toEqual({ key: "99", displayKey: "#99", url: "https://github.com/octo/demo/issues/99" });
    expect(calls.find((c) => c.args[1] === "create")!.input).toBe("Body");

    await call.value((c) => c("issues.comment", { ...ref, body: "Thanks" }));
    expect(calls.find((c) => c.args[1] === "comment")!.input).toBe("Thanks");

    await call.value((c) => c("issues.update", { ...ref, title: "Renamed", labels: ["triage"], assignees: ["octo", "alice"] }));
    const edit = calls.find((c) => c.args[1] === "edit")!.args.join(" ");
    expect(edit).toContain("--title Renamed");
    expect(edit).toContain("--add-label triage --remove-label bug");
    expect(edit).toContain("--add-assignee alice");
    expect(edit).not.toContain("--remove-assignee");

    await call.value((c) => c("issues.setState", { ...ref, state: "Completed" }));
    expect(calls.some((c) => c.args.join(" ").includes("closeIssue") && c.args.includes("reason=COMPLETED"))).toBe(true);
    await call.value((c) => c("issues.react", { ...ref, content: "heart", reacted: true }));
    expect(calls.some((c) => c.args.join(" ").includes("addReaction") && c.args.includes("content=HEART"))).toBe(true);
  });

  test("other repositories are read-only and unknown trackers are unsupported", async () => {
    const readOnly: any = await call
      .value((c) => c("issues.comment", { ...ref, scope: "someone/else", body: "hi" }))
      .catch((e) => e);
    expect(readOnly._tag).toBe("IssueOperationError");
    expect(readOnly.reason).toBe("read-only");
    const unsupported: any = await call
      .value((c) => c("issues.detail", { ...ref, tracker: "linear" }))
      .catch((e) => e);
    expect(unsupported._tag).toBe("IssueUnavailableError");
    expect(unsupported.reason).toBe("tracker-unsupported");
    const linked: any = await call.value((c) => c("issues.linkedThreads", { tracker: "github", host: "github.com", scope: "octo/demo", key: "12" }));
    expect(linked.threads).toEqual([]);
  });

  test("helpers", () => {
    expect(closeReasonFor("open")).toBeNull();
    expect(closeReasonFor("Not planned")).toBe("NOT_PLANNED");
    expect(closeReasonFor("Wontfix")).toBeUndefined();
    expect(searchQuery("o/r", { state: "open", sort: "created" })).toBe("repo:o/r is:issue is:open sort:created-desc");
    expect(parseIssueTemplate("x.md", "no front matter")).toBeNull();
  });
});
