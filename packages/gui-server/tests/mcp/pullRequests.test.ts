import { describe, expect, test } from "bun:test";

import { McpTokens, mcpServer, type RpcCall } from "../../src/mcp/server.ts";
import type { ToolkitThread } from "../../src/mcp/toolkits/pullRequestSupport.ts";
import { PUSH_WITH_HOOKS, WATCH_UNSUPPORTED, pullRequestTools } from "../../src/mcp/toolkits/pullRequests.ts";
import { applyLinkCommand } from "../../src/orch2/threadLinks.ts";
import type { ThreadDoc } from "../../src/orch2/store.ts";

type Json = Record<string, any>;
type Run = { code: number; stdout: string; stderr: string };

const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): Run => ({ code: 1, stdout: "", stderr });

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 111..222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,4 @@",
  " keep",
  "-old",
  "+new one",
  "+new two",
  " tail",
  "",
].join("\n");

const HEAD = "abcdef1234567890abcdef1234567890abcdef12";

/** One environment: a thread, its project, stubbed RPC handlers and command runners. */
function setup(
  overrides: {
    thread?: Partial<ToolkitThread>;
    rpc?: Record<string, (payload: Json) => unknown>;
    hookPath?: string;
    ask?: Parameters<typeof pullRequestTools>[0]["ask"];
  } = {},
) {
  const doc = {
    id: "thread-a",
    projectId: "project-1",
    branch: "feat/x",
    worktreePath: null,
    deletedAt: null,
    runtimeMode: "approval-required",
    pullRequests: [],
    ...overrides.thread,
  } as unknown as ThreadDoc & ToolkitThread;
  const calls: Array<{ method: string; payload: Json }> = [];
  const ghCalls: Array<{ args: readonly string[]; input?: string }> = [];
  const gitCalls: Array<readonly string[]> = [];
  const handlers: Record<string, (payload: Json) => unknown> = {
    "orchestration.dispatchCommand": (command) => {
      const result = applyLinkCommand(doc, command, "2026-12-08T00:00:00.000Z");
      if ("error" in result) throw new Error(result.error);
      return { sequence: 1 };
    },
    "pullRequests.detail": () => ({
      url: "https://github.com/acme/app/pull/7",
      title: "Add thing",
      state: "open",
      isDraft: false,
      author: { login: "alice" },
      headBranch: "feat/x",
      baseBranch: "main",
      headSha: HEAD,
      mergeability: "mergeable",
      autoMergeEnabled: false,
      body: "Body text",
      checks: [
        { name: "build", status: "success", url: null },
        {
          name: "test",
          status: "failure",
          url: "https://github.com/acme/app/actions/runs/11/job/22",
        },
        { name: "lint", status: "pending", url: null },
      ],
    }),
    "pullRequests.activity": () => ({
      reviewThreads: [
        {
          id: "T1",
          path: "src/app.ts",
          line: 2,
          isResolved: false,
          isOutdated: false,
          comments: [{ author: { login: "bob" }, body: "fix", createdAt: "t" }],
        },
        {
          id: "T2",
          path: "src/app.ts",
          line: 3,
          isResolved: true,
          isOutdated: false,
          comments: [],
        },
      ],
      comments: [
        {
          id: "C1",
          kind: "issue-comment",
          author: { login: "bob" },
          body: "hi",
          createdAt: "t",
          path: null,
          reviewState: null,
        },
      ],
      commentsTruncated: false,
      reviewThreadsTruncated: false,
    }),
    "pullRequests.checks": () => ({
      checks: [
        { name: "build", status: "success", url: null },
        {
          name: "test",
          status: "failure",
          url: "https://github.com/acme/app/actions/runs/11/job/22",
        },
        { name: "external", status: "failure", url: "https://ci.example.com/1" },
      ],
    }),
    "pullRequests.summary": () => ({ state: "merged", headBranch: "feat/x" }),
    "pullRequests.list": () => ({
      entries: [
        {
          number: 7,
          title: "Add thing",
          url: "https://github.com/acme/app/pull/7",
          author: { login: "alice" },
          headBranch: "feat/x",
          baseBranch: "main",
          state: "open",
          isDraft: false,
          reviewDecision: "approved",
          checksState: "passing",
          updatedAt: "2026-12-01",
        },
      ],
      errors: [],
      truncated: false,
    }),
    "pullRequests.reviewGuide": () => ({
      guide: { headSha: "old" },
      run: null,
      currentHeadSha: HEAD,
    }),
    "pullRequests.generateReviewGuide": () => ({}),
    "pullRequests.update": () => undefined,
    "pullRequests.setLabels": () => undefined,
    "pullRequests.requestReviewers": () => undefined,
    "pullRequests.runAction": () => undefined,
    "pullRequests.comment": () => undefined,
    "pullRequests.replyToThread": () => undefined,
    "pullRequests.setThreadResolution": () => undefined,
    "pullRequests.submitReview": () => undefined,
    "pullRequests.invalidate": () => undefined,
    ...overrides.rpc,
  };
  const rpc: RpcCall = async <T>(method: string, payload: unknown) => {
    calls.push({ method, payload: payload as Json });
    const handler = handlers[method];
    if (!handler) throw new Error(`No RPC method ${method}`);
    return (await handler(payload as Json)) as T;
  };
  const gh = { responses: [] as Array<(args: readonly string[]) => Run | undefined> };
  const tools = pullRequestTools({
    rpc,
    thread: (id) => (id === doc.id ? doc : undefined),
    projects: () => [{ id: "project-1", title: "App", workspaceRoot: "/work/app" }],
    git: async (_cwd, args) => {
      gitCalls.push(args);
      if (args[0] === "remote") return ok("git@github.com:acme/app.git\n");
      if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return ok("feat/x\n");
      if (args[0] === "rev-parse" && args.includes("--git-path"))
        return ok(`${overrides.hookPath ?? "/nonexistent/hooks/pre-push"}\n`);
      if (args[0] === "config") return fail("");
      return ok();
    },
    ...(overrides.ask ? { ask: overrides.ask } : {}),
    gh: async (_cwd, args, input) => {
      ghCalls.push({ args, ...(input === undefined ? {} : { input }) });
      for (const respond of gh.responses) {
        const reply = respond(args);
        if (reply) return reply;
      }
      return fail(`unexpected gh ${args.join(" ")}`);
    },
  });
  const tokens = new McpTokens();
  const server = mcpServer({ tokens, tools, enabled: () => true, version: "1.0.0" });
  const token = tokens.issue("thread-a");
  let id = 0;
  const rpcCall = async (method: string, params?: unknown) => {
    const response = (await server.route(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method,
          ...(params === undefined ? {} : { params }),
        }),
      }),
      "/mcp",
    )) as Response;
    return (await response.json()) as { result?: Json };
  };
  const call = async (name: string, args: Json = {}) =>
    (await rpcCall("tools/call", { name, arguments: args })).result as {
      isError: boolean;
      structuredContent?: Json;
      content: Array<{ text?: string }>;
    };
  const methods = () => calls.map((entry) => entry.method);
  return { doc, calls, ghCalls, gitCalls, gh, call, rpcCall, methods, tools };
}

describe("pull request tools", () => {
  test("list every upstream tool with object schemas and the pull-requests capability", async () => {
    const { rpcCall, tools } = setup();
    const listed = (await rpcCall("tools/list")).result?.tools as Array<{
      name: string;
      inputSchema: { type: string };
    }>;
    expect(listed.map((tool) => tool.name)).toEqual([
      "link_pull_request",
      "link_pull_requests",
      "unlink_pull_request",
      "unlink_pull_requests",
      "list_thread_pull_requests",
      "watch_pull_request",
      "unwatch_pull_request",
      "write_pull_request_guides",
      "read_pull_request_guide",
      "pull_request_read",
      "pull_request_list",
      "pull_request_create",
      "pull_request_update",
      "pull_request_respond",
      "pull_request_review",
      "pull_request_merge",
      "ci_logs",
      "ci_rerun",
    ]);
    expect(listed.every((tool) => tool.inputSchema.type === "object")).toBe(true);
    expect(tools.every((tool) => tool.capability === "pull-requests")).toBe(true);
    expect(tools.some((tool) => /T3|t3_/.test(tool.description))).toBe(false);
  });

  test("link, relink, list and unlink a pull request on the thread", async () => {
    const { call, doc } = setup();
    const linked = await call("link_pull_request", {
      url: "https://github.com/Acme/App/pull/7/files",
    });
    expect(linked.isError).toBe(false);
    expect(linked.structuredContent).toEqual({
      host: "github.com",
      repository: "acme/app",
      number: 7,
      url: "https://github.com/Acme/App/pull/7",
      alreadyLinked: false,
    });
    expect(doc.pullRequests?.[0]).toMatchObject({
      repository: "acme/app",
      number: 7,
      source: "agent",
    });
    expect(
      (await call("link_pull_request", { repository: "acme/app", number: 7 })).structuredContent
        ?.alreadyLinked,
    ).toBe(true);

    const listed = await call("list_thread_pull_requests");
    expect(listed.structuredContent).toMatchObject({
      pullRequests: [
        {
          repository: "acme/app",
          number: 7,
          source: "agent",
          watching: false,
          state: null,
          stack: null,
        },
      ],
      chains: [],
      nextCursor: null,
    });

    expect(
      (await call("unlink_pull_request", { repository: "acme/app", number: 7 })).structuredContent
        ?.wasLinked,
    ).toBe(true);
    expect(
      (await call("unlink_pull_request", { repository: "acme/app", number: 7 })).structuredContent
        ?.wasLinked,
    ).toBe(false);
    expect(doc.pullRequests).toEqual([]);
  });

  test("bad targets and linked environments are refused", async () => {
    const { call } = setup();
    const notPr = await call("link_pull_request", { url: "https://github.com/acme/app/issues/3" });
    expect(notPr.isError).toBe(true);
    expect(notPr.content[0]?.text).toContain("not a recognised pull request URL");
    expect(
      (await call("link_pull_request", { repository: "github.com/acme/app", number: 1 })).content[0]
        ?.text,
    ).toBe("Pass repository as owner/repo, without the host.");
    expect((await call("link_pull_request", {})).content[0]?.text).toBe(
      "Pass either url, or both repository and number.",
    );
    const custom = await call("link_pull_request", {
      url: "https://git.corp/x/y/-/merge_requests/4",
      repository: "x/y",
      number: 4,
    });
    expect(custom.structuredContent).toMatchObject({
      host: "git.corp",
      repository: "x/y",
      number: 4,
    });
    const env = await call("pull_request_list", { environmentId: "env-2" });
    expect(env.isError).toBe(true);
    expect(env.content[0]?.text).toContain("no linked environments");
    expect(
      (await call("link_pull_request", { threadId: "ghost", repository: "a/b", number: 1 }))
        .content[0]?.text,
    ).toBe("Thread ghost was not found.");
  });

  test("link several, then unlink by last known state", async () => {
    const { call, doc } = setup();
    const result = await call("link_pull_requests", {
      urls: [
        "https://github.com/acme/app/pull/1",
        "https://github.com/acme/app/pull/2",
        "https://github.com/acme/app/pull/1",
        "nope",
      ],
    });
    expect(result.structuredContent).toEqual({
      linked: [{ host: "github.com", repository: "acme/app", numbers: [1, 2] }],
      alreadyLinked: [],
      linkedCount: 2,
      invalidUrls: ["nope"],
    });
    doc.pullRequests![0]!.snapshot = { state: "merged" };
    const unlinked = await call("unlink_pull_requests", { states: ["merged", "closed"] });
    expect(unlinked.structuredContent).toEqual({
      unlinked: [{ host: "github.com", repository: "acme/app", state: "merged", numbers: [1] }],
      unlinkedCount: 1,
      remaining: 1,
    });
    expect(
      (await call("list_thread_pull_requests", { states: ["merged"] })).structuredContent
        ?.pullRequests,
    ).toEqual([]);
  });

  test("watching fails as unsupported; unwatching a PR that is not watched changes nothing", async () => {
    const { call, methods } = setup();
    const watched = await call("watch_pull_request", { repository: "acme/app", number: 7 });
    expect(watched.isError).toBe(true);
    expect(watched.content[0]?.text).toBe(WATCH_UNSUPPORTED);
    const unwatched = await call("unwatch_pull_request", { repository: "acme/app", number: 7 });
    expect(unwatched.structuredContent).toMatchObject({
      number: 7,
      watching: false,
      wasWatching: false,
    });
    expect(methods()).toEqual([]);
  });

  test("pull_request_read finds the branch's PR and pages its sections", async () => {
    const { call, gh, ghCalls } = setup({
      thread: {
        branchPullRequest: {
          number: 7,
          repository: "acme/app",
          url: "https://github.com/acme/app/pull/7",
        },
      },
    });
    gh.responses.push((args) => (args[0] === "pr" && args[1] === "diff" ? ok(PATCH) : undefined));
    const read = await call("pull_request_read", {
      include: ["body", "threads", "comments", "diff", "checks"],
    });
    expect(read.isError).toBe(false);
    const out = read.structuredContent!;
    expect(out).toMatchObject({
      repository: "acme/app",
      number: 7,
      title: "Add thing",
      author: "alice",
      headSha: HEAD,
      behindBy: null,
      checks: { passed: 1, pending: 1, failed: ["test"] },
      unresolvedThreads: 1,
      body: "Body text",
    });
    expect(out.conversation.reviewThreads.map((t: Json) => t.id)).toEqual(["T1"]);
    expect(out.conversation.reviewThreads[0].comments[0]).toEqual({
      author: "bob",
      body: "fix",
      createdAt: "t",
    });
    expect(out.conversation.comments[0]).toMatchObject({ id: "C1", author: "bob" });
    expect(out.conversation.nextCursor).toBeNull();
    expect(out.diff).toEqual({ patch: PATCH, truncated: false, nextCursor: null });
    expect(out.checkRuns).toHaveLength(3);
    expect(ghCalls[0]!.args).toEqual(["pr", "diff", "7", "-R", "acme/app"]);

    const bad = await call("pull_request_read", { cursor: "garbage" });
    expect(bad.content[0]?.text).toContain("This cursor is not from this tool");
  });

  test("a thread with no branch PR asks for a number", async () => {
    const { call } = setup();
    const read = await call("pull_request_read");
    expect(read.isError).toBe(true);
    expect(read.content[0]?.text).toContain("This thread's branch has no known PR");
  });

  test("pull_request_list maps the project's listing", async () => {
    const { call, calls } = setup();
    const listed = await call("pull_request_list", { state: "all", limit: 5 });
    expect(listed.structuredContent).toEqual({
      pullRequests: [
        {
          number: 7,
          title: "Add thing",
          url: "https://github.com/acme/app/pull/7",
          author: "alice",
          headBranch: "feat/x",
          baseBranch: "main",
          state: "open",
          isDraft: false,
          reviewDecision: "approved",
          checksState: "passing",
          updatedAt: "2026-12-01",
        },
      ],
      truncated: false,
      nextCursor: null,
    });
    expect(calls[0]).toEqual({
      method: "pullRequests.list",
      payload: { projectId: "project-1", state: "all", involvement: "all", limit: 5 },
    });
    expect((await call("pull_request_list", { cursor: "abc" })).isError).toBe(true);
  });

  test("pull_request_create pushes without hooks below full access, opens the PR and links it", async () => {
    const { call, gh, ghCalls, gitCalls, doc } = setup();
    gh.responses.push((args) => (args[1] === "list" ? ok("[]") : undefined));
    gh.responses.push((args) =>
      args[1] === "create" ? ok("Creating...\nhttps://github.com/acme/app/pull/9\n") : undefined,
    );
    gh.responses.push((args) => (args[1] === "edit" ? fail("label missing") : undefined));
    const created = await call("pull_request_create", {
      title: "T",
      body: "B",
      draft: true,
      labels: ["bug"],
    });
    expect(created.isError).toBe(false);
    expect(created.structuredContent).toEqual({
      host: "github.com",
      repository: "acme/app",
      number: 9,
      url: "https://github.com/acme/app/pull/9",
      headBranch: "feat/x",
      created: true,
      note: "Its labels could not be added. Add them with pull_request_update, which says why if it fails.",
    });
    expect(gitCalls).toContainEqual(["push", "--no-verify", "-u", "origin", "feat/x"]);
    const create = ghCalls.find((entry) => entry.args[1] === "create")!;
    expect(create.args).toEqual([
      "pr",
      "create",
      "-R",
      "acme/app",
      "--head",
      "feat/x",
      "--title",
      "T",
      "--body-file",
      "-",
      "--draft",
    ]);
    expect(create.input).toBe("B");
    expect(doc.pullRequests?.[0]).toMatchObject({ number: 9, source: "created" });
    expect(
      (await call("pull_request_create", { title: "T", body: "B", private: true })).isError,
    ).toBe(true);
  });

  test("pull_request_create returns the branch's open PR and runs hooks at full access", async () => {
    const { call, gh, gitCalls } = setup({ thread: { runtimeMode: "full-access" } });
    gh.responses.push((args) =>
      args[1] === "list"
        ? ok(JSON.stringify([{ number: 7, url: "https://github.com/acme/app/pull/7" }]))
        : undefined,
    );
    const created = await call("pull_request_create", { title: "T", body: "B" });
    expect(created.structuredContent).toMatchObject({ number: 7, created: false });
    expect(gitCalls).toContainEqual(["push", "-u", "origin", "feat/x"]);
  });

  test("pull_request_create asks before running push hooks below full access; no means no push", async () => {
    const hookPath = `${import.meta.dir}/pullRequests.test.ts`;
    const asked: string[] = [];
    let answer: string | null = null;
    const { call, gh, gitCalls } = setup({
      hookPath,
      ask: async (_threadId, question) => {
        asked.push(question.question);
        return answer;
      },
    });
    gh.responses.push((args) =>
      args[1] === "list" ? ok(JSON.stringify([{ number: 7, url: "https://github.com/acme/app/pull/7" }])) : undefined,
    );
    const declined = await call("pull_request_create", { title: "T", body: "B" });
    expect(declined.isError).toBe(true);
    expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
    expect(asked[0]).toContain("feat/x");
    expect(asked[0]).toContain(hookPath);
    answer = PUSH_WITH_HOOKS;
    const pushed = await call("pull_request_create", { title: "T", body: "B" });
    expect(pushed.isError).toBe(false);
    expect(gitCalls).toContainEqual(["push", "-u", "origin", "feat/x"]);
    expect(asked).toHaveLength(2);
  });

  test("pull_request_update and pull_request_respond call the matching handlers", async () => {
    const { call, methods, calls } = setup();
    expect((await call("pull_request_update", { number: 7 })).isError).toBe(true);
    const updated = await call("pull_request_update", {
      number: 7,
      title: "New",
      addLabels: ["bug"],
      requestReviewers: ["bob", "acme/core"],
      ready: true,
      state: "closed",
    });
    expect(updated.structuredContent).toEqual({
      host: "github.com",
      repository: "acme/app",
      number: 7,
      url: "https://github.com/acme/app/pull/7",
    });
    expect(methods()).toEqual([
      "pullRequests.update",
      "pullRequests.setLabels",
      "pullRequests.requestReviewers",
      "pullRequests.runAction",
      "pullRequests.runAction",
    ]);
    expect(calls[2]!.payload.reviewers).toEqual([
      { id: "bob", kind: "user" },
      { id: "acme/core", kind: "team" },
    ]);
    expect(calls[3]!.payload.action).toBe("ready");
    expect(calls[4]!.payload.action).toBe("close");

    calls.length = 0;
    const responded = await call("pull_request_respond", {
      number: 7,
      reviewThreadId: "T1",
      body: "done",
      resolved: true,
    });
    expect(responded.structuredContent).toMatchObject({ replied: true, resolved: true });
    expect(methods()).toEqual(["pullRequests.replyToThread", "pullRequests.setThreadResolution"]);
    expect(
      (await call("pull_request_respond", { number: 7, resolved: true })).content[0]?.text,
    ).toBe("Pass body, or reviewThreadId with resolved.");
  });

  test("pull_request_review places line comments by the diff and checks the head", async () => {
    const { call, gh, calls } = setup();
    gh.responses.push((args) => (args[1] === "diff" ? ok(PATCH) : undefined));
    expect(
      (await call("pull_request_review", { number: 7, verdict: "approve" })).content[0]?.text,
    ).toContain("Approving needs expectedHeadSha");
    const moved = await call("pull_request_review", {
      number: 7,
      verdict: "approve",
      expectedHeadSha: "1234567",
    });
    expect(moved.content[0]?.text).toContain("The PR head moved");
    const missing = await call("pull_request_review", {
      number: 7,
      verdict: "comment",
      comments: [{ path: "src/app.ts", line: 40, body: "?" }],
    });
    expect(missing.content[0]?.text).toBe(
      "src/app.ts line 40 (new side) is not in this PR's diff. Comment on a changed line or one shown around it.",
    );
    const reviewed = await call("pull_request_review", {
      number: 7,
      verdict: "approve",
      expectedHeadSha: HEAD.slice(0, 10),
      body: "LGTM",
      comments: [
        { path: "src/app.ts", line: 2, body: "nice" },
        { path: "src/app.ts", line: 2, side: "old", body: "gone" },
      ],
    });
    expect(reviewed.isError).toBe(false);
    const submit = calls.find((entry) => entry.method === "pullRequests.submitReview")!;
    expect(submit.payload).toMatchObject({
      repository: "acme/app",
      number: 7,
      verdict: "approve",
      body: "LGTM",
      expectedHeadSha: HEAD.slice(0, 10),
      comments: [
        {
          path: "src/app.ts",
          body: "nice",
          position: { kind: "added", newLine: 2, side: "right" },
        },
        {
          path: "src/app.ts",
          body: "gone",
          position: { kind: "deleted", oldLine: 2, side: "left" },
        },
      ],
    });
  });

  test("pull_request_merge checks the head, merges and reads the state back", async () => {
    const { call, calls } = setup();
    expect(
      (await call("pull_request_merge", { number: 7, expectedHeadSha: "9999999" })).isError,
    ).toBe(true);
    expect(calls.some((entry) => entry.method === "pullRequests.runAction")).toBe(false);
    const merged = await call("pull_request_merge", {
      number: 7,
      expectedHeadSha: HEAD,
      method: "squash",
    });
    expect(merged.structuredContent).toMatchObject({ number: 7, state: "merged" });
    expect(calls.find((entry) => entry.method === "pullRequests.runAction")!.payload).toMatchObject(
      {
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: HEAD,
      },
    );
    const stacked = await call("pull_request_merge", {
      number: 7,
      expectedHeadSha: HEAD,
      stack: true,
    });
    expect(stacked.content[0]?.text).toContain("is not in a stack this host can merge");
  });

  test("a merge whose read-back fails says not to merge again", async () => {
    const { call } = setup({
      rpc: {
        "pullRequests.summary": () => {
          throw new Error("offline");
        },
      },
    });
    const merged = await call("pull_request_merge", {
      number: 7,
      expectedHeadSha: HEAD,
      auto: true,
    });
    expect(merged.isError).toBe(false);
    expect(merged.structuredContent?.state).toBeNull();
    expect(merged.structuredContent?.note).toContain("Auto-merge is on");
  });

  test("ci_logs tails failing Actions jobs; ci_rerun re-runs them", async () => {
    const { call, gh, ghCalls, methods } = setup();
    const log = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    gh.responses.push((args) =>
      args[1] === "repos/acme/app/actions/jobs/22/logs" ? ok(`${log}\n`) : undefined,
    );
    gh.responses.push((args) =>
      args[3] === "repos/acme/app/actions/jobs/22/rerun" ? ok() : undefined,
    );
    const logs = await call("ci_logs", { number: 7, tailLines: 3 });
    expect(logs.structuredContent?.checks).toEqual([
      {
        name: "test",
        url: "https://github.com/acme/app/actions/runs/11/job/22",
        log: "line 8\nline 9\nline 10",
        truncated: true,
        detail: null,
      },
      {
        name: "external",
        url: "https://ci.example.com/1",
        log: null,
        truncated: false,
        detail:
          "This check is not a GitHub Actions job, so its log cannot be read here. Open its url.",
      },
    ]);
    expect((await call("ci_logs", { number: 7, check: "nope" })).content[0]?.text).toContain(
      "No check named nope",
    );

    const rerun = await call("ci_rerun", { number: 7, check: "test" });
    expect(rerun.structuredContent?.checks).toEqual([{ name: "test", rerun: true, detail: null }]);
    expect(ghCalls.at(-1)!.args).toEqual([
      "api",
      "-X",
      "POST",
      "repos/acme/app/actions/jobs/22/rerun",
    ]);
    expect(methods()).toContain("pullRequests.invalidate");
  });

  test("review guides: start runs, join a running one, and read a stale guide", async () => {
    let running = false;
    const { call, calls } = setup({
      rpc: {
        "pullRequests.reviewGuide": () =>
          running
            ? { guide: null, run: { _tag: "Running", headSha: HEAD }, currentHeadSha: HEAD }
            : { guide: { headSha: "old" }, run: null, currentHeadSha: HEAD },
      },
    });
    const written = await call("write_pull_request_guides", {
      pullRequests: [
        { url: "https://github.com/acme/app/pull/7" },
        { url: "https://github.com/other/repo/pull/1" },
        { url: "bad" },
      ],
    });
    expect(written.structuredContent?.guides).toEqual([
      {
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        outcome: "started",
        detail: null,
      },
      {
        host: "github.com",
        repository: "other/repo",
        number: 1,
        url: "https://github.com/other/repo/pull/1",
        outcome: "failed",
        detail:
          "No project in this environment is a checkout of other/repo, so its pull requests cannot be read here. Add one with openseek_project_create.",
      },
      expect.objectContaining({ url: "bad", outcome: "failed" }),
    ]);
    expect(
      calls.find((entry) => entry.method === "pullRequests.generateReviewGuide")!.payload,
    ).toEqual({
      projectId: "project-1",
      repository: "acme/app",
      number: 7,
    });
    running = true;
    const joined = await call("write_pull_request_guides", {
      pullRequests: [{ repository: "acme/app", number: 7 }],
    });
    expect(joined.structuredContent?.guides[0].outcome).toBe("running");

    running = false;
    const read = await call("read_pull_request_guide", { repository: "acme/app", number: 7 });
    expect(read.structuredContent).toMatchObject({
      guide: { headSha: "old" },
      currentHeadSha: HEAD,
      stale: true,
    });
  });
});
