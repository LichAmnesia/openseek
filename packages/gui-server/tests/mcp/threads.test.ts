import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type McpCaller, type McpClientCaller, McpTokens, mcpServer } from "../../src/mcp/server.ts";
import { threadTools } from "../../src/mcp/toolkits/threads.ts";
import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore, threadProjection, threadShell } from "../../src/orch2/store.ts";
import { AttachmentStore, attachmentHandlers } from "../../src/rpc/handlers/attachments.ts";
import { vcsHandlers } from "../../src/rpc/handlers/vcs.ts";
import type { PlainHandlers } from "../../src/rpc/server.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "openseek-thread-tools-")));
const repo = join(dir, "repo");
mkdirSync(repo, { recursive: true });
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
gitIn(repo, "init", "-q", "-b", "main");
gitIn(repo, "config", "user.email", "test@example.com");
gitIn(repo, "config", "user.name", "Test");
writeFileSync(join(repo, "README.md"), "hello\n");
gitIn(repo, "add", ".");
gitIn(repo, "commit", "-q", "-m", "init");

/** Completes runs at once, except those of threads in `hold`, which wait for an abort. */
class FakeRunner implements TurnRunner {
  hold = new Set<string>();
  async run(request: TurnRunRequest) {
    request.onText("Hello from the agent");
    if (this.hold.has(request.threadId)) {
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()));
    }
    if (request.signal.aborted) return { status: "cancelled" as const };
    return { status: "completed" as const };
  }
}

const MODEL = { instanceId: "openseek", model: "default" };
let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;

let store: OrchStore;
let runner: FakeRunner;
let dispatcher: Dispatcher;
let rpc: <T = unknown>(method: string, payload: unknown) => Promise<T>;
let server: ReturnType<typeof mcpServer>;
let projectId: string;
let caller: string;

/** A thread id calls as that thread's agent; an McpCaller may be an outside client. */
type Who = string | McpCaller;
const call = async (who: Who, name: string, args: Record<string, unknown> = {}) =>
  (await server.callTool({ name, arguments: args }, typeof who === "string" ? { threadId: who } : who)) as {
    isError: boolean;
    structuredContent?: Record<string, any>;
    content: Array<{ type: string; text?: string }>;
  };
const ok = async (threadId: Who, name: string, args: Record<string, unknown> = {}) => {
  const result = await call(threadId, name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
  return result.structuredContent as Record<string, any>;
};
const errorOf = async (threadId: Who, name: string, args: Record<string, unknown> = {}) => {
  const result = await call(threadId, name, args);
  expect(result.isError).toBe(true);
  return String(result.content[0]?.text);
};

const command = (body: Record<string, unknown>) =>
  rpc("orchestration.dispatchCommand", { commandId: id("cmd"), ...body });

async function createThread(options: { runtimeMode?: string; interactionMode?: string; title?: string } = {}) {
  const threadId = id("thread");
  await command({
    type: "thread.create",
    threadId,
    projectId,
    title: options.title ?? "New thread",
    modelSelection: MODEL,
    runtimeMode: options.runtimeMode ?? "auto",
    interactionMode: options.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
}

const send = (threadId: string, text: string, messageId = id("msg")) =>
  command({ type: "message.dispatch", threadId, messageId, text, attachments: [] });

/** A thread whose agent is mid-turn: the caller of the tools. */
async function liveCaller(options: { runtimeMode?: string } = {}) {
  const threadId = await createThread({ title: "Caller", ...options });
  runner.hold.add(threadId);
  await send(threadId, "Coordinate the work");
  return threadId;
}

beforeEach(async () => {
  const root = mkdtempSync(join(dir, "env-"));
  store = new OrchStore(join(root, "orch.sqlite"));
  runner = new FakeRunner();
  const attachments = new AttachmentStore(join(root, "attachments"));
  dispatcher = new Dispatcher(store, runner, undefined, (threadId, sent) => attachments.claim(threadId, sent));
  const handlers: PlainHandlers = {
    ...orch2Handlers(store, dispatcher, {
      scratchRoot: join(root, "scratch"),
      projectsRoot: join(root, "projects"),
      worktreesRoot: join(root, "worktrees"),
    }),
    ...vcsHandlers({ worktreeRoot: join(root, "vcs-worktrees") }),
    ...attachmentHandlers(attachments),
  };
  rpc = async <T,>(method: string, payload: unknown) => {
    const handler = handlers[method] as (payload: unknown, context: { signal: AbortSignal }) => Promise<unknown>;
    if (!handler) throw new Error(`No RPC method ${method}`);
    return (await handler(payload, { signal: AbortSignal.timeout(30_000) })) as T;
  };
  server = mcpServer({
    tokens: new McpTokens(),
    tools: threadTools({
      rpc: rpc as never,
      store,
      environmentId: "env-test",
      origin: () => "http://127.0.0.1:9",
      settings: () => ({}),
    }),
    enabled: () => true,
    version: "test",
  });
  projectId = id("project");
  await rpc("projects.mutate", {
    type: "project.create",
    commandId: id("cmd"),
    projectId,
    title: "Repo",
    workspaceRoot: repo,
  });
  caller = await liveCaller();
});

afterAll(() => {
  for (const thread of store?.threads.values() ?? []) runner.hold.delete(thread.id);
});

describe("openseek thread tools", () => {
  test("every tool is listed under its OpenSeek name with an object input schema", () => {
    const listed = server.listTools({ threadId: caller });
    const names = listed.map((tool) => tool.name).sort();
    expect(names).toEqual(
      [
        "openseek_attachment_discard",
        "openseek_attachment_prepare_upload",
        "openseek_pending_request",
        "openseek_queue",
        "openseek_thread_configure",
        "openseek_thread_handoff",
        "openseek_thread_import",
        "openseek_thread_interrupt",
        "openseek_thread_launch",
        "openseek_thread_list",
        "openseek_thread_organize",
        "openseek_thread_read",
        "openseek_thread_search",
        "openseek_thread_send",
        "openseek_thread_send_attachments",
        "openseek_thread_transfer",
        "openseek_thread_update",
        "openseek_thread_wait",
        "openseek_worktree_handoff",
        "openseek_worktree_list",
        "openseek_worktree_status",
        "send_to_user",
      ].sort(),
    );
    for (const tool of listed) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.description).not.toMatch(/t3_|T3 Code/);
    }
  });

  test("list and read show threads and their conversation", async () => {
    const other = await createThread({ title: "Fix the parser" });
    await send(other, "Please fix the parser");
    await ok(caller, "openseek_thread_wait", { threadId: other, timeoutMs: 2000 });
    const list = await ok(caller, "openseek_thread_list");
    expect(list.projectId).toBe(projectId);
    expect(list.currentThreadId).toBe(caller);
    expect(list.threads.map((thread: any) => thread.threadId)).toContain(other);
    const row = list.threads.find((thread: any) => thread.threadId === other);
    expect(row.status).toBe("completed");
    expect(row.link).toContain("env-test");

    const titled = await ok(caller, "openseek_thread_list", { titleContains: "parser" });
    expect(titled.threads.map((thread: any) => thread.threadId)).toEqual([other]);
    const running = await ok(caller, "openseek_thread_list", { statuses: ["running"] });
    expect(running.threads.map((thread: any) => thread.threadId)).toEqual([caller]);

    const read = await ok(caller, "openseek_thread_read", { threadId: other });
    expect(read.thread.threadId).toBe(other);
    expect(read.items.map((item: any) => item.type)).toEqual(["user_message", "assistant_message"]);
    expect(read.items[0].text).toBe("Please fix the parser");
    expect(read.recentRuns[0].status).toBe("completed");

    const cut = await ok(caller, "openseek_thread_read", { threadId: other, maxCharsPerItem: 5 });
    expect(cut.items[0].textTruncated).toBe(true);
    expect(cut.note).toContain("textOffset");
    const rest = await ok(caller, "openseek_thread_read", {
      threadId: other,
      itemId: cut.items[0].itemId,
      textOffset: cut.items[0].nextTextOffset,
      maxCharsPerItem: 5,
    });
    expect(rest.items[0].text).toBe("e fix");
    expect(rest.items[0].nextTextOffset).toBe(10);
  });

  test("a missing thread suggests the id the agent meant", async () => {
    const launched = await ok(caller, "openseek_thread_launch", { title: "Worker" });
    const bare = String(launched.threadId).slice("mcp:".length);
    const message = await errorOf(caller, "openseek_thread_read", { threadId: bare });
    expect(message).toContain(`Did you mean \`${launched.threadId}\``);
  });

  test("send starts an idle thread, and wait returns its finished run", async () => {
    const target = await createThread();
    const sent = await ok(caller, "openseek_thread_send", { threadId: target, message: "Do the thing" });
    expect(sent.delivery).toBe("started");
    const waited = await ok(caller, "openseek_thread_wait", { threadId: target, timeoutMs: 2000 });
    expect(waited).toMatchObject({ threadId: target, runId: sent.runId, status: "completed", timedOut: false });

    const retried = await ok(caller, "openseek_thread_send", {
      threadId: target,
      message: "Once",
      clientRequestId: "k1",
    });
    const again = await ok(caller, "openseek_thread_send", {
      threadId: target,
      message: "Once",
      clientRequestId: "k1",
    });
    expect(again.runId).toBe(retried.runId);

    const idle = await createThread();
    expect(await ok(caller, "openseek_thread_wait", { threadId: idle })).toMatchObject({
      runId: null,
      status: "idle",
      timedOut: false,
    });
  });

  test("a send to a busy thread queues, steering is refused, and unsupported options fail", async () => {
    const busy = await createThread();
    runner.hold.add(busy);
    await send(busy, "Long task");
    const queued = await ok(caller, "openseek_thread_send", { threadId: busy, message: "Next", mode: "queue" });
    expect(queued.delivery).toBe("queued");
    expect(await errorOf(caller, "openseek_thread_send", { threadId: busy, message: "x", mode: "steer" })).toContain(
      "Steering",
    );
    expect(await errorOf(caller, "openseek_thread_send", { threadId: busy, message: "x", freshContext: true })).toContain(
      "freshContext",
    );
    expect(
      await errorOf(caller, "openseek_thread_send", { threadId: busy, message: "x", outputSchema: { type: "object" } }),
    ).toContain("outputSchema");

    const queue = await ok(caller, "openseek_queue", { action: "list", threadId: busy });
    expect(queue.items).toEqual([{ queuedRunId: queued.runId, text: "Next", truncated: false }]);
    await ok(caller, "openseek_queue", { action: "edit", threadId: busy, queuedRunId: queued.runId, text: "Edited" });
    expect((await ok(caller, "openseek_queue", { action: "read", threadId: busy, queuedRunId: queued.runId })).text).toBe(
      "Edited",
    );
    expect(
      await errorOf(caller, "openseek_queue", {
        action: "promote_to_steer",
        threadId: busy,
        queuedRunId: queued.runId,
        targetRunId: queued.runId,
      }),
    ).toContain("not available in OpenSeek");
    await ok(caller, "openseek_queue", { action: "cancel", threadId: busy, queuedRunId: queued.runId });
    expect((await ok(caller, "openseek_queue", { action: "list", threadId: busy })).items).toEqual([]);

    const interrupted = await ok(caller, "openseek_thread_interrupt", { threadId: busy });
    expect(interrupted.status).toBe("interrupt_requested");
    const waited = await ok(caller, "openseek_thread_wait", { threadId: busy, runId: interrupted.runId, timeoutMs: 2000 });
    expect(waited.status).toBe("interrupted");
    expect((await ok(caller, "openseek_thread_interrupt", { threadId: busy })).status).toBe("no_active_run");
  });

  test("writes need a live caller and a target within its modes", async () => {
    const broader = await createThread({ runtimeMode: "full-access" });
    expect(await errorOf(caller, "openseek_thread_send", { threadId: broader, message: "hi" })).toContain(
      "above this caller's auto/default limit",
    );
    // Reading is allowed.
    await ok(caller, "openseek_thread_read", { threadId: broader });

    const idleCaller = await createThread();
    expect(await errorOf(idleCaller, "openseek_thread_organize", { action: "pin" })).toBe(
      "The calling provider no longer owns an active thread run.",
    );
    expect(await errorOf(caller, "openseek_thread_launch", { title: "x", runtimeMode: "full-access" })).toContain(
      "broader than parent mode auto",
    );
    expect(await errorOf(caller, "openseek_thread_list", { environmentId: "elsewhere" })).toContain(
      "no linked environments",
    );
  });

  test("update, organize and configure change the thread", async () => {
    const target = await createThread();
    const renamed = await ok(caller, "openseek_thread_update", { threadId: target, action: "rename", title: "Renamed\nmore" });
    expect(renamed.title).toBe("Renamed");
    expect(store.threads.get(target)?.titleRenamed).toBe(true);
    expect(await errorOf(caller, "openseek_thread_update", { threadId: target, action: "rename" })).toContain(
      "rename requires title",
    );

    await ok(caller, "openseek_thread_organize", { threadId: target, action: "pin" });
    expect(store.threads.get(target)?.pinnedAt).not.toBeNull();
    await ok(caller, "openseek_thread_organize", { threadId: target, action: "settle" });
    expect(store.threads.get(target)?.settledOverride).toBe("settled");
    expect(await errorOf(caller, "openseek_thread_organize", { threadId: target, action: "snooze" })).toBe(
      "snooze requires snoozedUntil.",
    );
    await ok(caller, "openseek_thread_organize", { threadId: target, action: "archive" });
    expect(store.threads.get(target)?.archivedAt).not.toBeNull();

    const config = await ok(caller, "openseek_thread_configure", {});
    expect(config).toMatchObject({ threadId: caller, runtimeMode: "auto", interactionMode: "default" });
    const other = await createThread();
    await ok(caller, "openseek_thread_configure", {
      threadId: other,
      modelSelection: { instanceId: "openseek", model: "deepseek-reasoner" },
    });
    expect(store.threads.get(other)?.modelSelection.model).toBe("deepseek-reasoner");
    expect(
      await errorOf(caller, "openseek_thread_configure", {
        threadId: other,
        modelSelection: { instanceId: "openseek", model: "x", options: [{ id: "_t3/session-mode", value: "yolo" }] },
      }),
    ).toContain("sets the agent's own mode");

    expect((await ok(caller, "openseek_pending_request", { action: "list" })).requestIds).toEqual([]);
  });

  test("fork copies a thread and status reports the transfer", async () => {
    const source = await createThread();
    await send(source, "Context to keep");
    await Bun.sleep(5);
    const forked = await ok(caller, "openseek_thread_transfer", { action: "fork", threadId: source, title: "Branch off" });
    const child = store.threads.get(forked.targetThreadId);
    expect(child?.title).toBe("Branch off");
    expect(child?.createdBy).toBe("agent");
    const status = await ok(caller, "openseek_thread_transfer", { action: "status", threadId: source });
    expect(status.transfers).toEqual([
      { id: `fork:${forked.targetThreadId}`, sourceThreadId: source, targetThreadId: forked.targetThreadId, status: "resolved_portable" },
    ]);
  });

  test("search finds titles first, then message text", async () => {
    const titled = await createThread({ title: "Refactor the tokenizer" });
    const talked = await createThread({ title: "Something else" });
    await send(talked, "we should look at the tokenizer later");
    await Bun.sleep(5);
    const found = await ok(caller, "openseek_thread_search", { query: "tokenizer" });
    expect(found.currentThreadId).toBe(caller);
    expect(found.matches[0]).toMatchObject({ threadId: titled, source: "title" });
    expect(found.matches.find((match: any) => match.threadId === talked)?.source).toBe("user");
  });

  test("launch starts a thread with the caller's setup and replays a retried request", async () => {
    const launched = await ok(caller, "openseek_thread_launch", {
      title: "Worker",
      message: "Write the docs",
      clientRequestId: "launch-1",
    });
    expect(launched.projectId).toBe(projectId);
    expect(launched.modelSelection).toEqual(MODEL);
    expect(launched.runId).not.toBeNull();
    const doc = store.threads.get(launched.threadId)!;
    expect(doc.runtimeMode).toBe("auto");
    expect(doc.title).toBe("Worker");
    expect(doc.creationSource).toBe("mcp");
    const again = await ok(caller, "openseek_thread_launch", {
      title: "Worker",
      message: "Write the docs",
      clientRequestId: "launch-1",
    });
    expect(again.threadId).toBe(launched.threadId);
    expect(again.runId).toBe(launched.runId);
    expect(store.threads.get(launched.threadId)!.runs).toHaveLength(1);

    expect(
      await errorOf(caller, "openseek_thread_launch", { title: "x", attachments: [{ type: "file", id: "thread-x-bin", name: "a.txt", mimeType: "text/plain", sizeBytes: 3 }] }),
    ).toBe("A new thread accepts only pending attachment uploads.");
  });

  test("attachments: prepare, discard only by the owner, and send", async () => {
    const prepared = await ok(caller, "openseek_attachment_prepare_upload", {
      upload: { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 },
    });
    expect(prepared.attachmentId).toStartWith("pending-");
    expect(prepared.uploadUrl).toBe(`http://127.0.0.1:9${prepared.relativeUrl}`);
    const other = await liveCaller();
    expect(await errorOf(other, "openseek_attachment_discard", { attachmentId: prepared.attachmentId })).toBe(
      "Only the caller that prepared a pending upload can discard it.",
    );
    await ok(caller, "openseek_attachment_discard", { attachmentId: prepared.attachmentId });

    const target = await createThread();
    const sent = await ok(caller, "openseek_thread_send_attachments", {
      threadId: target,
      message: "See attached",
      attachments: [{ type: "file", id: "pending-abc-txt", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 }],
    });
    expect(sent.threadId).toBe(target);
    const message = store.threads.get(target)!.items.find((item) => item.messageId === sent.messageId);
    expect(message?.text).toBe("See attached");
    expect(
      await errorOf(caller, "openseek_thread_send_attachments", {
        threadId: target,
        attachments: [{ type: "file", id: "someone-elses-bin", name: "x.txt", mimeType: "text/plain", sizeBytes: 1 }],
      }),
    ).toBe("Attachments must be pending uploads or already belong to the target thread.");
  });

  test("send_to_user echoes the message for a live caller", async () => {
    expect(await ok(caller, "send_to_user", { message: "**Draft**" })).toEqual({
      sentMessage: "**Draft**",
      message: "Shown to the user. Don't repeat it.",
    });
  });

  test("cross-environment handoff and import fail as unsupported", async () => {
    expect(await errorOf(caller, "openseek_thread_handoff", {})).toContain("no linked environments");
    expect(
      await errorOf(caller, "openseek_thread_import", {
        source: { environmentId: "env-other", threadId: "t", handoffId: "h" },
        projectId,
        title: "Moved",
        modelSelection: MODEL,
        messages: [],
      }),
    ).toBe("Only a linked environment moving a thread here can import one.");
  });

  test("worktree status, handoff and list", async () => {
    const before = await ok(caller, "openseek_worktree_status");
    expect(before).toEqual({
      attached: false,
      worktreePath: null,
      branch: null,
      projectWorkspaceRoot: repo,
      defaultStartFromOrigin: false,
    });
    expect(await errorOf(caller, "openseek_worktree_handoff", { branch: "main" })).toContain(
      "Branch 'main' already exists",
    );
    const handed = await ok(caller, "openseek_worktree_handoff", {
      branch: "feat/mcp-handoff",
      continuationPrompt: "Carry on in the worktree",
    });
    expect(handed).toMatchObject({
      branch: "feat/mcp-handoff",
      baseRef: "main",
      startedFromOrigin: false,
      setupScript: { status: "no-script" },
      continuation: { status: "scheduled", delivery: "queued" },
    });
    expect(existsSync(handed.worktreePath)).toBe(true);
    const doc = store.threads.get(caller)!;
    expect(doc.worktreePath).toBe(handed.worktreePath);
    expect(doc.branch).toBe("feat/mcp-handoff");
    expect((await ok(caller, "openseek_worktree_status")).attached).toBe(true);
    expect(await errorOf(caller, "openseek_worktree_handoff", { branch: "feat/other" })).toContain(
      "is already attached to worktree",
    );

    const refs = await ok(caller, "openseek_worktree_list", { refKind: "local" });
    expect(refs.isRepo).toBe(true);
    const branch = refs.refs.find((ref: any) => ref.name === "feat/mcp-handoff");
    expect(branch.worktreePath).toBe(handed.worktreePath);
    runner.hold.delete(caller);
  });
});

/** An outside MCP client: `client:<sessionId>`, with no calling thread. */
const client = (sessionId: string, access: McpClientCaller["access"], linked = false): McpCaller => ({
  threadId: `client:${sessionId}`,
  client: { sessionId, label: `Env ${sessionId}`, access, linked },
});

describe("openseek thread tools from outside clients", () => {
  test("a read-only client lists and waits but cannot send, launch or read with a side effect", async () => {
    const reader = client("reader", "read-only");
    const other = await createThread({ title: "User work" });
    expect(await errorOf(reader, "openseek_thread_list")).toContain(
      "Pass projectId: this MCP client is not running inside an OpenSeek thread.",
    );
    const list = await ok(reader, "openseek_thread_list", { projectId });
    expect(list.currentThreadId).toBeNull();
    expect(list.threads.map((thread: any) => thread.threadId)).toContain(other);
    expect((await ok(reader, "openseek_thread_list", { allProjects: true })).projectId).toBeNull();
    expect((await ok(reader, "openseek_thread_wait", { threadId: other })).threadId).toBe(other);
    // Writes are hidden from a read-only sign-in; the toolkit refuses them too.
    expect(await errorOf(reader, "openseek_thread_send", { threadId: other, message: "hi" })).toContain(
      "this sign-in is read only",
    );
    expect(await errorOf(reader, "openseek_thread_read", { threadId: other })).toContain("this sign-in is read only");
    expect(server.listTools(reader).map((tool) => tool.name)).not.toContain("openseek_thread_launch");
  });

  test("an auto client launches a thread that carries its link, then sends, reads and waits on it", async () => {
    const linked = client("env-a", "auto", true);
    expect(await errorOf(linked, "openseek_thread_launch", { title: "Remote" })).toContain("Pass projectId");
    expect(
      await errorOf(linked, "openseek_thread_launch", { title: "Too broad", projectId, modelSelection: MODEL, runtimeMode: "full-access" }),
    ).toContain("broader than parent mode auto");
    const launched = await ok(linked, "openseek_thread_launch", {
      title: "Remote work",
      projectId,
      modelSelection: MODEL,
      message: "Start here",
    });
    const doc = store.threads.get(launched.threadId)!;
    expect(doc.linkOrigin).toEqual({ sessionId: "env-a", label: "Env env-a", access: "auto" });
    expect(doc.runtimeMode).toBe("auto");
    // The wire carries it, as upstream's thread shell and projection do.
    expect((threadShell(doc) as any).linkOrigin).toEqual(doc.linkOrigin);
    expect((threadProjection(doc) as any).thread.linkOrigin).toEqual(doc.linkOrigin);
    await ok(linked, "openseek_thread_wait", { threadId: launched.threadId, timeoutMs: 2000 });
    await ok(linked, "openseek_thread_send", { threadId: launched.threadId, message: "And then this" });
    const waited = await ok(linked, "openseek_thread_wait", { threadId: launched.threadId, timeoutMs: 2000 });
    expect(waited.status).toBe("completed");
    const read = await ok(linked, "openseek_thread_read", { threadId: launched.threadId });
    expect(JSON.stringify(read)).toContain("And then this");
    expect(await errorOf(linked, "openseek_worktree_list")).toContain("Pass threadId");

    // Forks of the link's thread keep its origin.
    const fork = await ok(linked, "openseek_thread_transfer", { action: "fork", threadId: launched.threadId });
    expect(store.threads.get(fork.targetThreadId)?.linkOrigin).toMatchObject({ sessionId: "env-a" });

    // Tools that act as the calling thread need one.
    expect(await errorOf(linked, "send_to_user", { message: "hi" })).toMatch(/acts as the calling OpenSeek thread|running inside OpenSeek/);
    expect(await errorOf(linked, "openseek_worktree_status")).toContain("acts as the calling OpenSeek thread");
    expect(await errorOf(linked, "openseek_worktree_handoff", { branch: "feat/x" })).toMatch(/acts as the calling OpenSeek thread|running inside OpenSeek/);
  });

  test("a link below full access changes only its own threads; a full-access link is not fenced", async () => {
    const first = client("env-a", "auto", true);
    const launched = await ok(first, "openseek_thread_launch", { title: "A's work", projectId, modelSelection: MODEL });
    const users = await createThread({ title: "User thread" });

    const second = client("env-b", "auto", true);
    expect(await errorOf(second, "openseek_thread_send", { threadId: launched.threadId, message: "hijack" })).toBe(
      "This work was started from Env env-b through a linked environment, so it may change only threads that link started. A link paired with full access is not limited this way.",
    );
    expect(await errorOf(second, "openseek_thread_send", { threadId: users, message: "hijack" })).toContain(
      "it may change only threads that link started",
    );
    // A narrower link is refused a broader target by its approved access, named as the link's.
    const narrow = client("env-c", "approval-required", true);
    expect(await errorOf(narrow, "openseek_thread_send", { threadId: users, message: "hi" })).toContain(
      "above the environment link's approved approval-required access",
    );
    // Agents in a fenced link's thread are fenced by that link too.
    runner.hold.add(launched.threadId);
    await send(launched.threadId, "work");
    expect(await errorOf(launched.threadId, "openseek_thread_send", { threadId: users, message: "hi" })).toContain(
      "started from Env env-a",
    );

    const full = client("env-full", "full-access", true);
    const sent = await ok(full, "openseek_thread_send", { threadId: users, message: "from full access" });
    expect(sent.threadId).toBe(users);
    await ok(full, "openseek_thread_send", { threadId: launched.threadId, message: "also fine", mode: "queue" });
    runner.hold.delete(launched.threadId);
  });
});
