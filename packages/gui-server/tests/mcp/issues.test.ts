import { describe, expect, test } from "bun:test";

import { McpTokens, mcpServer, type RpcCall } from "../../src/mcp/server.ts";
import { issueTools } from "../../src/mcp/toolkits/issues.ts";
import type { ToolkitThread } from "../../src/mcp/toolkits/pullRequestSupport.ts";
import { applyLinkCommand } from "../../src/orch2/threadLinks.ts";
import type { ThreadDoc } from "../../src/orch2/store.ts";

type Json = Record<string, any>;

const DETAIL = {
  tracker: "github",
  host: "github.com",
  scope: "acme/app",
  key: "12",
  displayKey: "#12",
  title: "Crash on start",
  url: "https://github.com/acme/app/issues/12",
  author: { login: "alice" },
  state: { category: "open", name: "Open" },
  createdAt: "2026-12-01",
  updatedAt: "2026-12-02",
  closedAt: null,
  assignees: [{ login: "bob" }],
  labels: [{ name: "bug" }],
  writable: true,
  capabilities: { comment: true },
  states: [{ category: "open", name: "Open" }],
  body: "It crashes.",
  comments: [{ id: "c1", author: { login: "bob" }, body: "Same here", createdAt: "2026-12-02" }],
  commentsCursor: "older",
  linkedPullRequests: [
    { url: "https://github.com/acme/app/pull/7", title: "Fix", state: "open", closesIssue: true },
  ],
};

function setup() {
  const doc = {
    id: "thread-a",
    projectId: "project-1",
    branch: null,
    worktreePath: null,
    deletedAt: null,
    issues: [],
  } as unknown as ThreadDoc & ToolkitThread;
  const calls: Array<{ method: string; payload: Json }> = [];
  const handlers: Record<string, (payload: Json) => unknown> = {
    "orchestration.dispatchCommand": (command) => {
      const result = applyLinkCommand(doc, command, "2026-12-08T00:00:00.000Z");
      if ("error" in result) throw new Error(result.error);
      return { sequence: 1 };
    },
    "issues.list": () => ({
      entries: [{ ...DETAIL, projectId: "project-1", commentCount: 1 }],
      errors: [{ projectId: "project-2", projectTitle: "Docs", message: "gh failed" }],
      nextCursors: { "github.com acme/app": "CUR" },
    }),
    "issues.detail": (payload) => ({ ...DETAIL, writable: payload.projectId === "project-1" }),
    "issues.create": () => ({
      key: "13",
      displayKey: "#13",
      url: "https://github.com/acme/app/issues/13",
    }),
    "issues.comment": () => undefined,
    "issues.setState": () => undefined,
  };
  const rpc: RpcCall = async <T>(method: string, payload: unknown) => {
    calls.push({ method, payload: payload as Json });
    const handler = handlers[method];
    if (!handler) throw new Error(`No RPC method ${method}`);
    return (await handler(payload as Json)) as T;
  };
  const origins: Record<string, string> = {
    "/work/app": "https://github.com/acme/app.git",
    "/work/docs": "git@github.com:acme/docs.git",
    "/work/local": "",
  };
  const tools = issueTools({
    rpc,
    thread: (id) => (id === doc.id ? doc : undefined),
    projects: () => [
      { id: "project-1", title: "App", workspaceRoot: "/work/app" },
      { id: "project-2", title: "Docs", workspaceRoot: "/work/docs" },
      { id: "project-3", title: "Local", workspaceRoot: "/work/local" },
    ],
    git: async (cwd) =>
      origins[cwd]
        ? { code: 0, stdout: `${origins[cwd]}\n`, stderr: "" }
        : { code: 2, stdout: "", stderr: "no origin" },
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
  return { doc, calls, call, rpcCall, tools };
}

const ref = {
  projectId: "project-1",
  tracker: "github",
  host: "github.com",
  scope: "acme/app",
  key: "12",
};

describe("issue tools", () => {
  test("list every upstream tool under the issues capability", async () => {
    const { rpcCall, tools } = setup();
    const listed = (await rpcCall("tools/list")).result?.tools as Array<{
      name: string;
      inputSchema: { type: string };
    }>;
    expect(listed.map((tool) => tool.name)).toEqual([
      "list_issues",
      "read_issue",
      "create_issue",
      "comment_on_issue",
      "set_issue_state",
      "link_issue",
      "unlink_issue",
      "list_thread_issues",
    ]);
    expect(listed.every((tool) => tool.inputSchema.type === "object")).toBe(true);
    expect(tools.every((tool) => tool.capability === "issues")).toBe(true);
    expect(tools.some((tool) => /T3|t3_/.test(tool.description))).toBe(false);
  });

  test("list_issues reads the thread's project and maps entries", async () => {
    const { call, calls } = setup();
    const listed = await call("list_issues", { limit: 5, cursors: { "github.com acme/app": "X" } });
    expect(listed.isError).toBe(false);
    expect(calls[0]).toEqual({
      method: "issues.list",
      payload: {
        projectId: "project-1",
        state: "open",
        limit: 5,
        cursors: { "github.com acme/app": "X" },
      },
    });
    expect(listed.structuredContent).toEqual({
      issues: [
        {
          ...ref,
          url: "https://github.com/acme/app/issues/12",
          displayKey: "#12",
          title: "Crash on start",
          state: { category: "open", name: "Open" },
          author: "alice",
          assignees: ["bob"],
          labels: ["bug"],
          updatedAt: "2026-12-02",
          commentCount: 1,
        },
      ],
      nextCursors: { "github.com acme/app": "CUR" },
      errors: [{ projectId: "project-2", message: "gh failed" }],
    });
    const none = await call("list_issues", { projectId: "project-3" });
    expect(none.content[0]?.text).toBe("Project project-3 was not found or has no issue tracker.");
  });

  test("read_issue by key or URL; a URL resolves through the project that holds it", async () => {
    const { call, calls } = setup();
    const byKey = await call("read_issue", { key: "#12" });
    expect(calls[0]!.payload).toEqual(ref);
    expect(byKey.structuredContent).toMatchObject({
      ...ref,
      url: "https://github.com/acme/app/issues/12",
      displayKey: "#12",
      writable: true,
      author: "alice",
      assignees: ["bob"],
      labels: ["bug"],
      body: "It crashes.",
      comments: [{ id: "c1", author: "bob", body: "Same here", createdAt: "2026-12-02" }],
      commentsTruncated: true,
      linkedPullRequests: [
        {
          url: "https://github.com/acme/app/pull/7",
          title: "Fix",
          state: "open",
          closesIssue: true,
        },
      ],
    });

    calls.length = 0;
    await call("read_issue", { url: "https://github.com/acme/docs/issues/4#issuecomment-1" });
    expect(calls[0]!.payload).toEqual({
      projectId: "project-2",
      tracker: "github",
      host: "github.com",
      scope: "acme/docs",
      key: "4",
    });

    calls.length = 0;
    await call("read_issue", { url: "https://github.com/someone/else/issues/9" });
    expect(calls[0]!.payload.projectId).toBe("project-1");

    expect((await call("read_issue", {})).content[0]?.text).toContain("Pass either url, or key");
    expect(
      (await call("read_issue", { url: "https://github.com/acme/app/pull/7" })).content[0]?.text,
    ).toContain("not a recognised issue URL");
    expect(
      (await call("read_issue", { url: "https://gitlab.com/a/b/issues/1" })).content[0]?.text,
    ).toContain("github.com only");
  });

  test("create, comment on and move issues", async () => {
    const { call, calls } = setup();
    const created = await call("create_issue", { title: "New bug", labels: ["bug"] });
    expect(created.structuredContent).toEqual({
      projectId: "project-1",
      tracker: "github",
      host: "github.com",
      scope: "acme/app",
      key: "13",
      url: "https://github.com/acme/app/issues/13",
      displayKey: "#13",
    });
    expect(calls[0]!.payload).toEqual({
      projectId: "project-1",
      tracker: "github",
      host: "github.com",
      scope: "acme/app",
      title: "New bug",
      body: "",
      labels: ["bug"],
      assignees: [],
    });

    const commented = await call("comment_on_issue", { key: "12", body: "On it" });
    expect(commented.structuredContent).toEqual(ref);
    expect(calls[1]).toEqual({ method: "issues.comment", payload: { ...ref, body: "On it" } });

    const moved = await call("set_issue_state", {
      url: "https://github.com/acme/app/issues/12",
      state: "Closed as completed",
    });
    expect(moved.structuredContent).toEqual({
      ...ref,
      url: "https://github.com/acme/app/issues/12",
    });
    expect(calls[2]).toEqual({
      method: "issues.setState",
      payload: { ...ref, state: "Closed as completed" },
    });
  });

  test("link, list and unlink issues on the thread", async () => {
    const { call, doc } = setup();
    const linked = await call("link_issue", { key: "12" });
    expect(linked.structuredContent).toEqual({
      ...ref,
      url: "https://github.com/acme/app/issues/12",
      alreadyLinked: false,
    });
    expect(doc.issues).toEqual([
      {
        ...ref,
        url: "https://github.com/acme/app/issues/12",
        displayKey: "#12",
        title: "Crash on start",
        source: "agent",
        linkedAt: "2026-12-08T00:00:00.000Z",
      },
    ]);
    const again = await call("link_issue", { url: "https://github.com/acme/app/issues/12" });
    expect(again.structuredContent?.alreadyLinked).toBe(true);

    const listed = await call("list_thread_issues");
    expect(listed.structuredContent).toEqual({
      issues: [
        {
          ...ref,
          url: "https://github.com/acme/app/issues/12",
          source: "agent",
          displayKey: "#12",
          title: "Crash on start",
        },
      ],
    });

    expect((await call("unlink_issue", { key: "12" })).structuredContent).toMatchObject({
      wasLinked: true,
    });
    expect(doc.issues).toEqual([]);
    expect((await call("unlink_issue", { key: "12" })).structuredContent).toEqual({
      ...ref,
      wasLinked: false,
    });
    expect((await call("list_thread_issues", { threadId: "ghost" })).content[0]?.text).toBe(
      "Thread ghost was not found.",
    );
  });
});
