import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore } from "../../src/orch2/store.ts";
import { McpTokens, mcpServer } from "../../src/mcp/server.ts";
import { orchestratorTools } from "../../src/mcp/toolkits/orchestrator.ts";
import { createScheduledTasks } from "../../src/rpc/handlers/scheduledTasks.ts";
import type { PlainHandlers } from "../../src/rpc/server.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-orchestrator-"));
let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;

/** Holds the parent's runs open; a child run answers with `childText` (or runs `childHook`). */
class FakeRunner implements TurnRunner {
  held = new Set<string>();
  childText = "child says hi";
  childHook: ((request: TurnRunRequest) => Promise<void>) | null = null;
  async run(request: TurnRunRequest) {
    if (this.held.has(request.threadId)) {
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()));
      return { status: "cancelled" as const };
    }
    if (this.childHook) await this.childHook(request);
    if (request.signal.aborted) return { status: "cancelled" as const };
    request.onText(this.childText);
    return { status: "completed" as const };
  }
}

const PROVIDERS = [
  {
    instanceId: "openseek",
    driver: "openseek",
    displayName: "OpenSeek",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      { slug: "default", name: "Default" },
      { slug: "fast", name: "Fast" },
    ],
  },
  {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: false,
    status: "error",
    message: "Codex is not installed on this machine.",
    auth: { status: "unknown" },
    models: [],
  },
];

let store: OrchStore;
let runner: FakeRunner;
let dispatcher: Dispatcher;
let handlers: PlainHandlers;
let server: ReturnType<typeof mcpServer>;
let projectId: string;
let schedules: ReturnType<typeof createScheduledTasks>;

const rpc = async <T = unknown>(method: string, payload: unknown, signal: AbortSignal = AbortSignal.timeout(10_000)) => {
  const handler = handlers[method];
  if (!handler) throw new Error(`No RPC method ${method}`);
  return (await (handler as (p: unknown, c: { signal: AbortSignal }) => Promise<unknown>)(payload, { signal })) as T;
};

const until = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** A parent thread whose run is in flight, as an agent calling these tools is. */
async function parentThread(runtimeMode = "auto", interactionMode = "default") {
  const threadId = id("parent");
  runner.held.add(threadId);
  await dispatcher.dispatch({
    type: "thread.create",
    commandId: id("cmd"),
    threadId,
    projectId,
    title: "Parent",
    modelSelection: { instanceId: "openseek", model: "default" },
    runtimeMode,
    interactionMode,
    branch: null,
    worktreePath: null,
    initialMessage: { messageId: id("msg"), text: "orchestrate", attachments: [] },
  });
  await until(() => store.threads.get(threadId)?.runs[0]?.status === "running");
  return threadId;
}

function call(threadId: string, name: string, args: Record<string, unknown> = {}) {
  return server.callTool({ name, arguments: args }, { threadId }) as Promise<{
    isError: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text?: string }>;
  }>;
}

async function ok(threadId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await call(threadId, name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
  return result.structuredContent as Record<string, any>;
}

async function fails(threadId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await call(threadId, name, args);
  expect(result.isError).toBe(true);
  return result.content[0]?.text ?? "";
}

beforeEach(() => {
  store = new OrchStore(join(dir, `${id("db")}.sqlite`));
  runner = new FakeRunner();
  dispatcher = new Dispatcher(store, runner);
  projectId = id("project");
  const at = new Date().toISOString();
  store.projects.set(projectId, {
    id: projectId,
    title: "Project",
    workspaceRoot: dir,
    defaultModelSelection: null,
    scripts: [],
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
  });
  const orch2 = orch2Handlers(store, dispatcher, {
    scratchRoot: join(dir, "scratch"),
    projectsRoot: join(dir, "projects"),
    worktreesRoot: join(dir, "worktrees"),
  });
  schedules = createScheduledTasks({
    file: join(dir, `${id("schedules")}.json`),
    launch: (input) =>
      (orch2["orchestration.launchThread"] as (p: unknown, c: unknown) => Promise<{ threadId: string }>)(input, {
        signal: new AbortController().signal,
      }),
    send: async (threadId, text) => {
      await dispatcher.dispatch({
        type: "message.dispatch",
        commandId: crypto.randomUUID(),
        threadId,
        messageId: crypto.randomUUID(),
        text,
        attachments: [],
      });
    },
  });
  handlers = {
    ...orch2,
    ...schedules.handlers,
    "server.getConfig": async () => ({
      providers: PROVIDERS,
      settings: { providerInstances: { openseek: { driver: "openseek", enabled: true } } },
    }),
  };
  server = mcpServer({
    tokens: new McpTokens(),
    tools: orchestratorTools({
      rpc,
      thread: (threadId) => store.threads.get(threadId),
      threads: () => store.threads.values(),
      project: (projectId) => store.projects.get(projectId),
      onThreadChange: (threadId, listener) => store.onThread(threadId, () => listener()),
      environmentId: "openseek-local",
    }),
    enabled: () => true,
    version: "1.0.0",
  });
});

afterAll(() => schedules?.stop());

describe("orchestrator toolkit", () => {
  test("lists every orchestration tool under the orchestration capability", () => {
    const names = server.listTools({ threadId: "any" }).map((tool) => tool.name);
    expect(names.sort()).toEqual(
      [
        "orchestrator_capabilities",
        "create_threads",
        "delegate_task",
        "task_status",
        "task_cancel",
        "schedule_task",
        "list_scheduled_tasks",
        "delete_scheduled_task",
        "run_scheduled_task_now",
        "request_secret",
        "ask_user_question",
        "openseek_background_wait",
        "openseek_submit_output",
        "openseek_workflow",
        "openseek_workflow_stop",
      ].sort(),
    );
    for (const tool of server.listTools({ threadId: "any" })) {
      expect(tool.description).not.toContain("t3_");
      expect(tool.description).not.toContain("T3 Code");
    }
  });

  test("capabilities list providers, the inherited model and constraints", async () => {
    const parent = await parentThread();
    const result = await ok(parent, "orchestrator_capabilities");
    expect(result.parentThreadId).toBe(parent);
    expect(result.inheritedProviderInstanceId).toBe("openseek");
    expect(result.inheritedModel).toBe("default");
    expect(result.runtimeMode).toBe("auto");
    const openseek = result.providers.find((p: any) => p.providerInstanceId === "openseek");
    expect(openseek.canRunChildTask).toBe(true);
    expect(openseek.models.map((m: any) => m.id)).toEqual(["default", "fast"]);
    const codex = result.providers.find((p: any) => p.providerInstanceId === "codex");
    expect(codex.canRunChildTask).toBe(false);
    expect(codex.constraints.join(" ")).toContain("not installed");
    const searched = await ok(parent, "orchestrator_capabilities", { search: "fast" });
    expect(searched.providers.find((p: any) => p.providerInstanceId === "openseek").models.map((m: any) => m.id)).toEqual([
      "fast",
    ]);
  });

  test("an async task runs in a child thread, wakes its parent, and reports its last message", async () => {
    const parent = await parentThread();
    // The child takes a moment, so the call returns while it still runs.
    runner.childHook = () => new Promise((resolve) => setTimeout(resolve, 50));
    const started = await ok(parent, "delegate_task", { task: "Say hi\nmore detail", role: "research" });
    expect(started.status).not.toBe("completed");
    expect(started.next).toContain("Completion wakes this thread");
    expect(started.taskId).toStartWith("task-");
    expect(started.childThreadId).not.toBe(parent);
    expect(started.link).toContain(started.childThreadId);
    expect(started.providerInstanceId).toBe("openseek");
    expect(started.model).toBe("default");
    const child = store.threads.get(started.childThreadId)!;
    expect(child.title).toBe("Say hi");
    expect(child.runtimeMode).toBe("auto");
    expect(String(child.items[0]?.text)).toStartWith("Act as the research sub-agent for this task.");
    // Completion wakes the parent with a message naming the task.
    await until(() =>
      store.threads.get(parent)!.items.some((item) => String(item.text ?? "").includes(started.taskId)),
    );
    const status = await ok(parent, "task_status", { taskId: started.taskId });
    expect(status.status).toBe("completed");
    expect(status.workState).toBe("result_available");
    expect(status.summary).toBe("child says hi");
    expect(status.latestTerminalSummary).toBe("child says hi");
    expect(status.next).toBeUndefined();
    // Only the delegating thread sees its tasks.
    const other = await parentThread();
    expect(await fails(other, "task_status", { taskId: started.taskId })).toContain("was not found");
  });

  test("a wait returns the result, and the submitted output wins over the last message", async () => {
    const parent = await parentThread();
    runner.childHook = async (request) => {
      await ok(request.threadId, "openseek_submit_output", { json: '{"answer":42}' });
      expect(await fails(request.threadId, "openseek_submit_output", { json: "{nope" })).toContain("not valid JSON");
    };
    const result = await ok(parent, "delegate_task", {
      task: "Compute",
      mode: "wait",
      target: { model: "fast" },
      runtimeMode: "approval-required",
    });
    expect(result.status).toBe("completed");
    expect(result.summary).toBe('{"answer":42}');
    expect(result.waitTimedOut).toBe(false);
    expect(result.model).toBe("fast");
    expect(store.threads.get(result.childThreadId)!.runtimeMode).toBe("approval-required");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A delivered result does not wake the parent.
    expect(store.threads.get(parent)!.items.some((item) => String(item.text ?? "").includes(result.taskId))).toBe(false);
  });

  test("a wait that times out leaves the child running, and its completion wakes the parent", async () => {
    const parent = await parentThread();
    let release: () => void = () => {};
    runner.childHook = (request) =>
      request.text === "Long job" ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
    const waited = await ok(parent, "delegate_task", { task: "Long job", mode: "wait", timeoutMs: 50 });
    expect(waited.waitTimedOut).toBe(true);
    expect(waited.next).toContain("Completion wakes this thread");
    expect(["queued", "starting", "running"]).toContain(waited.status);
    release();
    await until(() =>
      store.threads.get(parent)!.items.some((item) => String(item.text ?? "").includes(waited.taskId)),
    );
    expect((await ok(parent, "task_status", { taskId: waited.taskId })).status).toBe("completed");
  });

  test("task_cancel stops a running child and keeps a finished task's result", async () => {
    const parent = await parentThread();
    const originalRun = runner.run.bind(runner);
    // Children of this parent stay running until stopped.
    runner.run = async (request) => {
      if (request.threadId !== parent && request.text === "Stay busy") runner.held.add(request.threadId);
      return originalRun(request);
    };
    const busy = await ok(parent, "delegate_task", { task: "Stay busy" });
    await until(() => store.threads.get(busy.childThreadId)!.runs[0]!.status === "running");
    const cancelled = await ok(parent, "task_cancel", { taskId: busy.taskId, reason: "not needed" });
    expect(cancelled.status).toBe("cancel_requested");
    await until(() => store.threads.get(busy.childThreadId)!.runs[0]!.status === "interrupted");
    const status = await ok(parent, "task_status", { taskId: busy.taskId });
    expect(status.status).toBe("interrupted");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.threads.get(parent)!.items.some((item) => String(item.text ?? "").includes(busy.taskId))).toBe(false);

    const done = await ok(parent, "delegate_task", { task: "Quick", mode: "wait" });
    expect(done.status).toBe("completed");
    const again = await ok(parent, "task_cancel", { taskId: done.taskId });
    expect(again.status).toBe("completed");
    expect((await ok(parent, "task_status", { taskId: done.taskId })).summary).toBe("child says hi");
  });

  test("children never run broader than their parent, and targets are checked", async () => {
    const parent = await parentThread("auto-accept-edits", "plan");
    expect(await fails(parent, "delegate_task", { task: "x", runtimeMode: "full-access" })).toContain(
      "broader than parent mode",
    );
    expect(await fails(parent, "delegate_task", { task: "x", interactionMode: "default" })).toContain(
      "broader than parent mode",
    );
    expect(await fails(parent, "delegate_task", { task: "x", target: { model: "nope" } })).toContain(
      "is not advertised",
    );
    expect(await fails(parent, "delegate_task", { task: "x", target: { providerInstanceId: "codex" } })).toContain(
      "cannot run a child task",
    );
    expect(await fails(parent, "delegate_task", { task: "x", target: { providerInstanceId: "ghost" } })).toContain(
      "is not registered",
    );
    expect(await fails(parent, "delegate_task", { task: "x", target: { environmentId: "elsewhere" } })).toContain(
      "no linked environments",
    );
    expect(await fails(parent, "delegate_task", { task: "x", target: { projectId: "other" } })).toContain(
      "A local task runs in this thread's project",
    );
  });

  test("tools that start work need a live run", async () => {
    const parent = await parentThread();
    runner.held.delete(parent);
    await dispatcher.dispatch({ type: "thread.stop", commandId: id("cmd"), threadId: parent });
    await until(() => store.threads.get(parent)!.runs[0]!.status === "interrupted");
    expect(await fails(parent, "delegate_task", { task: "x" })).toContain("requires an active run");
    expect(await fails(parent, "create_threads", { threads: [{ prompt: "x" }] })).toContain("requires an active run");
  });

  test("create_threads makes top-level threads that inherit, once per clientRequestId", async () => {
    const parent = await parentThread();
    const first = await ok(parent, "create_threads", {
      threads: [{ prompt: "First job\nwith details" }, { title: "Named", target: { model: "fast" } }, {}],
      clientRequestId: "batch-1",
    });
    expect(first.threads).toHaveLength(3);
    expect(first.threads[0].title).toBe("First job");
    expect(first.threads[0].runId).not.toBeNull();
    expect(first.threads[1].title).toBe("Named");
    expect(first.threads[1].model).toBe("fast");
    expect(first.threads[1].status).toBe("idle");
    expect(first.threads[2].title).toBe("Parent thread 3");
    for (const thread of first.threads) expect(store.threads.get(thread.threadId)!.projectId).toBe(projectId);
    const again = await ok(parent, "create_threads", {
      threads: [{ prompt: "First job\nwith details" }, { title: "Named", target: { model: "fast" } }, {}],
      clientRequestId: "batch-1",
    });
    expect(again.threads.map((t: any) => t.threadId)).toEqual(first.threads.map((t: any) => t.threadId));
  });

  test("scheduled tasks: create, list, update, run now and delete", async () => {
    const parent = await parentThread("full-access");
    expect(await fails(parent, "schedule_task", { prompt: "x" })).toContain("needs `prompt` and `schedule`");
    const created = await ok(parent, "schedule_task", {
      prompt: "Check the build\nevery morning",
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
    expect(created.title).toBe("Check the build");
    expect(created.boundThreadId).toBe(parent);
    expect(created.enabled).toBe(true);
    expect(created.nextRunAt).not.toBeNull();
    const listed = await ok(parent, "list_scheduled_tasks");
    expect(listed.tasks.map((task: any) => task.scheduledTaskId)).toEqual([created.scheduledTaskId]);
    const updated = await ok(parent, "schedule_task", {
      scheduledTaskId: created.scheduledTaskId,
      enabled: false,
      title: "Renamed",
    });
    expect(updated.enabled).toBe(false);
    expect(updated.title).toBe("Renamed");
    expect(updated.prompt).toBe("Check the build\nevery morning");
    const ran = await ok(parent, "run_scheduled_task_now", { taskId: created.scheduledTaskId });
    expect(ran.threadId).toBe(parent);
    expect(ran.runCount).toBe(1);
    expect(ran.lastRunStatus).toBe("succeeded");
    expect(store.threads.get(parent)!.items.some((item) => item.text === "Check the build\nevery morning")).toBe(true);

    // A narrower caller cannot change or run a task that runs broader than it.
    const narrow = await parentThread("approval-required");
    expect(await fails(narrow, "delete_scheduled_task", { scheduledTaskId: created.scheduledTaskId })).toContain(
      "broader than parent mode",
    );
    expect(await fails(narrow, "run_scheduled_task_now", { taskId: created.scheduledTaskId })).toContain(
      "full-access",
    );

    const deleted = await ok(parent, "delete_scheduled_task", { scheduledTaskId: created.scheduledTaskId });
    expect(deleted).toEqual({ scheduledTaskId: created.scheduledTaskId, deleted: true });
    expect((await ok(parent, "list_scheduled_tasks")).tasks).toEqual([]);
    expect(await fails(parent, "run_scheduled_task_now", { taskId: created.scheduledTaskId })).toContain("not found");
  });

  test("a clientRequestId makes schedule_task create one task", async () => {
    const parent = await parentThread();
    const args = { prompt: "Daily", schedule: { type: "fixed_time", timeOfDay: "09:00" }, clientRequestId: "k1" };
    const first = await ok(parent, "schedule_task", args);
    const second = await ok(parent, "schedule_task", args);
    expect(second.scheduledTaskId).toBe(first.scheduledTaskId);
    expect((await ok(parent, "list_scheduled_tasks")).tasks).toHaveLength(1);
  });

  test("what OpenSeek lacks fails with a clear error", async () => {
    const parent = await parentThread();
    expect(await fails(parent, "request_secret", { label: "Token", reason: "For the API" })).toContain(
      "cannot ask for secrets",
    );
    expect(await fails(parent, "openseek_background_wait", { taskIds: ["b1"] })).toContain("background");
    expect(await fails(parent, "openseek_workflow", { action: "list" })).toContain("Workflows do not run");
    expect(await fails(parent, "openseek_workflow_stop", { threadId: parent, subagentId: "s1" })).toContain(
      "cannot stop",
    );
    expect(await fails(parent, "list_scheduled_tasks", { environmentId: "elsewhere" })).toContain(
      "no linked environments",
    );
  });

  test("an outside MCP client is refused: these tools act as the calling thread", async () => {
    const outside = { threadId: "client:env-a", client: { sessionId: "env-a", label: "Env A", access: "full-access" as const, linked: true } };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["delegate_task", { task: "Say hi" }],
      ["create_threads", { threads: [{ prompt: "x" }] }],
      ["list_scheduled_tasks", {}],
      ["orchestrator_capabilities", {}],
    ];
    for (const [name, args] of calls) {
      const result = (await server.callTool({ name, arguments: args }, outside)) as { isError: boolean; content: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      // The server hides thread-only tools from clients; the toolkit refuses the rest itself.
      expect(String(result.content[0]?.text)).toMatch(/acts as the calling OpenSeek thread|running inside OpenSeek/);
    }
  });
});
