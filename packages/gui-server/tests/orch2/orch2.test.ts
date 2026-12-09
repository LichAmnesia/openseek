import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { GitCheckpointer } from "../../src/orch2/checkpoints.ts";
import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore } from "../../src/orch2/store.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { rpc } from "../rpc/harness.ts";

const dir = mkdtempSync(join(tmpdir(), "orch2-"));
const info = { environmentId: "env-orch2", label: "T", serverVersion: "0.1.14", cwd: dir };

/** A runner the test steers: each run waits for `release` unless told to finish at once. */
class FakeRunner implements TurnRunner {
  calls: TurnRunRequest[] = [];
  gates = new Map<string, () => void>();
  hold = false;
  fail: string | null = null;
  script: ((request: TurnRunRequest) => void) | null = null;
  async run(request: TurnRunRequest) {
    this.calls.push(request);
    if (this.script) {
      this.script(request);
      return { status: "completed" as const };
    }
    request.onText("Hello ");
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.gates.set(request.runId, resolve);
        request.signal.addEventListener("abort", () => resolve());
      });
    }
    if (request.signal.aborted) return { status: "cancelled" as const };
    if (this.fail) return { status: "failed" as const, error: this.fail };
    request.onText("world");
    return { status: "completed" as const };
  }
}

let store: OrchStore;
let runner: FakeRunner;
let dispatcher: Dispatcher;
let server: ReturnType<typeof startUpstreamServer>;
let call: ReturnType<typeof rpc>;

const MODEL = { instanceId: "openseek", model: "default" };
let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;

function boot(dbPath?: string) {
  server?.stop(true);
  store = new OrchStore(dbPath);
  runner = new FakeRunner();
  const checkpointer = new GitCheckpointer();
  dispatcher = new Dispatcher(store, runner, checkpointer);
  server = startUpstreamServer({
    host: "127.0.0.1",
    port: 0,
    info,
    handlers: { ...bootHandlers(info), ...orch2Handlers(store, dispatcher, { scratchRoot: join(dir, "scratch"), projectsRoot: join(dir, "projects"), checkpointer, worktreesRoot: join(dir, "worktrees"), branchName: async () => "Feat/Add greeting!" }) },
  });
  call = rpc(server.port as number);
}

beforeEach(() => boot());
afterAll(() => server.stop(true));

const createProject = (projectId = id("project"), workspaceRoot = dir) =>
  call.value((c) =>
    c("projects.mutate", {
      type: "project.create",
      commandId: id("cmd"),
      projectId,
      title: "Demo",
      workspaceRoot,
    }),
  );

const createThread = async (projectId: string, threadId = id("thread")) => {
  await call.value((c) =>
    c("orchestration.dispatchCommand", {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: id("cmd"),
      threadId,
      projectId,
      title: "New thread",
      modelSelection: MODEL,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }),
  );
  return threadId;
};

const send = (threadId: string, text: string, messageId = id("msg")) =>
  call.value((c) =>
    c("orchestration.dispatchCommand", {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: id("cmd"),
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    }),
  );

const command = (body: Record<string, unknown>) =>
  call.value((c) => c("orchestration.dispatchCommand", { commandId: id("cmd"), ...body } as never));

describe("orchestration over the upstream protocol", () => {
  test("a created project and thread appear in the shell snapshot", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    const [snapshot]: any = await call.value((c) =>
      c("orchestration.subscribeShell", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(snapshot.snapshot.projects.map((p: any) => p.id)).toEqual([project.id]);
    expect(snapshot.snapshot.threads.map((t: any) => t.id)).toEqual([threadId]);
    expect(snapshot.snapshot.threads[0].status).toBe("idle");
  });

  test("a message runs a turn: user item, streamed assistant reply, completed run", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    await send(threadId, "hi");
    await dispatcher.idle();
    const [first]: any = await call.value((c) =>
      c("orchestration.subscribeThread", { threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    const projection = first.projection;
    expect(projection.runs.map((r: any) => r.status)).toEqual(["completed"]);
    expect(projection.turnItems.map((i: any) => [i.type, i.text])).toEqual([
      ["user_message", "hi"],
      ["assistant_message", "Hello world"],
    ]);
    expect(projection.turnItems[1].streaming).toBe(false);
  });

  test("text streams to a live thread subscriber as deltas", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    const items: any[] = [];
    const fiber = Effect.runFork(
      Effect.promise(() =>
        call.value(
          (c) =>
            c("orchestration.subscribeThread", { threadId }).pipe(
              Stream.tap((item: any) => Effect.sync(() => items.push(item))),
              Stream.takeUntil((item: any) => item.kind === "text-delta"),
              Stream.runDrain,
            ),
          "3 seconds",
        ),
      ),
    );
    await Bun.sleep(100);
    await send(threadId, "stream please");
    await Effect.runPromise(Fiber.join(fiber));
    const delta = items.find((i) => i.kind === "text-delta");
    expect(delta.chunk).toBe("Hello ");
    expect(delta.offset).toBe(0);
    runner.hold = false;
    for (const release of runner.gates.values()) release();
    await dispatcher.idle();
  });

  test("a second message waits for the active run, then sees the first exchange as history", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    await send(threadId, "one");
    await send(threadId, "two");
    const doc = store.threads.get(threadId)!;
    expect(doc.runs.map((r) => r.status)).toEqual(["running", "queued"]);
    runner.hold = false;
    for (const release of runner.gates.values()) release();
    await dispatcher.idle();
    expect(doc.runs.map((r) => r.status)).toEqual(["completed", "completed"]);
    expect(runner.calls[1]!.history).toEqual([
      { role: "user", text: "one" },
      { role: "assistant", text: "Hello world" },
    ]);
  });

  test("stopping the thread interrupts the active run and holds the queue until resumed", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    await send(threadId, "long");
    await send(threadId, "later");
    await command({ type: "thread.stop", threadId });
    await dispatcher.idle();
    const doc = store.threads.get(threadId)!;
    expect(doc.runs.map((r) => [r.status, r.queueHeld === true])).toEqual([
      ["interrupted", false],
      ["queued", true],
    ]);
    // The stop may land while the baseline is taken, before the runner starts; the queued run never runs.
    expect(runner.calls.length).toBeLessThanOrEqual(1);
    runner.hold = false;
    await command({ type: "queue.resume", threadId });
    await dispatcher.idle();
    expect(doc.runs.map((r) => r.status)).toEqual(["interrupted", "completed"]);
    expect(runner.calls.at(-1)!.text).toBe("later");
  });

  test("a queued message waits in the tray, not the timeline, and joins it when its run starts", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    await send(threadId, "one");
    await send(threadId, "two");
    const projection = async () => {
      const [first]: any = await call.value((c) =>
        c("orchestration.subscribeThread", { threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
      );
      return first.projection;
    };
    const waiting = await projection();
    expect(waiting.turnItems.filter((i: any) => i.type === "user_message").map((i: any) => i.text)).toEqual(["one"]);
    expect(waiting.visibleTurnItems.map((v: any) => v.position)).toEqual(waiting.turnItems.map((_: any, i: number) => i));
    expect(waiting.messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual(["one", "two"]);
    runner.hold = false;
    for (const release of runner.gates.values()) release();
    await dispatcher.idle();
    const done = await projection();
    expect(done.turnItems.map((i: any) => [i.type, i.text])).toEqual([
      ["user_message", "one"],
      ["assistant_message", "Hello world"],
      ["user_message", "two"],
      ["assistant_message", "Hello world"],
    ]);
    expect(done.turnItems.map((i: any) => i.ordinal)).toEqual([0, 1, 2, 3]);
  });

  test("queued runs can be edited, reordered, cancelled and sent now", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    await send(threadId, "active", "m-active");
    await send(threadId, "a", "m-a");
    await send(threadId, "b", "m-b");
    await send(threadId, "c", "m-c");
    const doc = store.threads.get(threadId)!;
    await command({ type: "queued-run.edit", threadId, runId: "run-m-a", text: "a, edited" });
    await expect(command({ type: "queued-run.edit", threadId, runId: "run-m-a", text: "  " })).rejects.toThrow();
    await command({ type: "queued-run.reorder", threadId, runId: "run-m-c", beforeRunId: "run-m-a" });
    await command({ type: "queued-run.cancel", threadId, runId: "run-m-b" });
    await expect(command({ type: "queued-run.cancel", threadId, runId: "run-m-b" })).rejects.toThrow();
    // Only a stopped thread sends a queued message now.
    await expect(command({ type: "queued-run.start", threadId, runId: "run-m-a" })).rejects.toThrow();
    await expect(
      command({ type: "queued-message.promote-to-steer", threadId, queuedRunId: "run-m-a", targetRunId: "run-m-active" }),
    ).rejects.toThrow();
    expect(doc.items.some((i) => i.messageId === "m-b")).toBe(false);
    await command({ type: "thread.stop", threadId });
    await dispatcher.idle();
    runner.hold = false;
    await command({ type: "queued-run.start", threadId, runId: "run-m-a" });
    await dispatcher.idle();
    expect(runner.calls.map((r) => r.text).slice(-2)).toEqual(["a, edited", "c"]);
    // Runs count in the order they ran; the cancelled one keeps its place.
    const ordered = [...doc.runs].sort((x, y) => x.ordinal - y.ordinal);
    expect(ordered.map((r) => [r.userMessageId, r.status])).toEqual([
      ["m-active", "interrupted"],
      ["m-b", "cancelled"],
      ["m-a", "completed"],
      ["m-c", "completed"],
    ]);
  });

  test("thinking that streams before the reply sits above it", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.script = (request) => {
      request.onReasoning?.("Planning.");
      request.onText("Answer.");
    };
    await send(threadId, "think first");
    await dispatcher.idle();
    runner.script = null;
    const doc = store.threads.get(threadId)!;
    expect(doc.items.map((i) => [i.type, i.text, i.ordinal])).toEqual([
      ["user_message", "think first", 0],
      ["reasoning", "Planning.", 1],
      ["assistant_message", "Answer.", 2],
    ]);
  });

  test("a failed run records its error on the thread shell", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.fail = "model unreachable";
    await send(threadId, "x");
    await dispatcher.idle();
    const [snapshot]: any = await call.value((c) =>
      c("orchestration.subscribeShell", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    const shell = snapshot.snapshot.threads.find((t: any) => t.id === threadId);
    expect(shell.status).toBe("failed");
    expect(shell.lastError).toBe("model unreachable");
    // The timeline shows it as upstream's error row.
    const [first]: any = await call.value((c) =>
      c("orchestration.subscribeThread", { threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(first.projection.turnItems.at(-1)).toMatchObject({
      type: "error",
      failure: { class: "transport_error", message: "model unreachable", code: null },
    });
  });

  test("an unknown command fails typed, and unknown threads are rejected", async () => {
    await expect(
      call.value((c) =>
        c("orchestration.dispatchCommand", { type: "thread.archive", commandId: id("cmd"), threadId: "nope" }),
      ),
    ).rejects.toMatchObject({ _tag: "OrchestrationV2DispatchCommandError" });
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    await expect(
      call.value((c) =>
        c("orchestration.dispatchCommand", { type: "thread.snooze", commandId: id("cmd"), threadId, until: "2099-01-01T00:00:00.000Z" }),
      ),
    ).rejects.toBeDefined();
  });

  test("archive moves a thread to archivedThreads; delete removes it", async () => {
    const project: any = await createProject();
    const a = await createThread(project.id);
    const b = await createThread(project.id);
    await call.value((c) => c("orchestration.dispatchCommand", { type: "thread.archive", commandId: id("cmd"), threadId: a }));
    await call.value((c) => c("orchestration.dispatchCommand", { type: "thread.delete", commandId: id("cmd"), threadId: b }));
    const snap: any = store.shellSnapshot();
    expect(snap.snapshot.threads.map((t: any) => t.id)).toEqual([]);
    expect(snap.snapshot.archivedThreads.map((t: any) => t.id)).toEqual([a]);
  });

  test("state survives a restart; a run that was in flight comes back interrupted, its queue held", async () => {
    const dbPath = join(dir, `orch-${++n}.sqlite`);
    boot(dbPath);
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.hold = true;
    await send(threadId, "in flight");
    await send(threadId, "waiting");
    store.close();
    boot(dbPath);
    const doc = store.threads.get(threadId)!;
    expect(store.projects.has(project.id)).toBe(true);
    // The queued message keeps its place, held until the user resumes the queue.
    expect(doc.runs.map((r) => [r.status, r.queueHeld === true])).toEqual([
      ["interrupted", false],
      ["queued", true],
    ]);
    const [snapshot]: any = await call.value((c) =>
      c("orchestration.subscribeShell", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(snapshot.snapshot.threads.find((t: any) => t.id === threadId).status).toBe("interrupted");
    expect(doc.items.find((i) => i.type === "assistant_message")!.streaming).toBe(false);
  });

  test("ensureScratch is idempotent", async () => {
    const a: any = await call.value((c) => c("projects.ensureScratch", {}));
    const b: any = await call.value((c) => c("projects.ensureScratch", {}));
    expect(a.projectId).toBe(b.projectId);
  });

  test("No project threads get their own folder, move between workspaces and become projects", async () => {
    const scratch: any = await call.value((c) => c("projects.ensureScratch", {}));
    const launched: any = await call.value((c) =>
      c("orchestration.launchThread", {
        commandId: id("cmd"),
        projectId: scratch.projectId,
        title: "Try a parser",
        modelSelection: MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      } as never),
    );
    const doc = store.threads.get(launched.threadId)!;
    expect(doc.worktreePath!.startsWith(join(dir, "scratch", "try-a-parser-"))).toBe(true);
    const folder = doc.worktreePath!;

    // Into a project, then back to No project: it keeps its own folder.
    const project: any = await createProject();
    const moved: any = await call.value((c) =>
      c("threads.moveWorkspace", { threadId: launched.threadId, target: { type: "project", projectId: project.id } }),
    );
    expect(moved).toEqual({ projectId: project.id, cwd: dir });
    expect(store.threads.get(launched.threadId)!.worktreePath).toBeNull();
    const elsewhere = mkdtempSync(join(tmpdir(), "orch2-dir-"));
    const toDir: any = await call.value((c) =>
      c("threads.moveWorkspace", { threadId: launched.threadId, target: { type: "directory", path: elsewhere } }),
    );
    expect(toDir.projectId).toBe(project.id);
    expect(toDir.cwd).toBe(realpathSync(elsewhere));
    const relative = await call
      .value((c) => c("threads.moveWorkspace", { threadId: launched.threadId, target: { type: "directory", path: "rel" } }))
      .catch((e) => e);
    expect(relative._tag).toBe("OrchestrationDispatchCommandError");
    const back: any = await call.value((c) =>
      c("threads.moveWorkspace", { threadId: launched.threadId, target: { type: "scratch" } }),
    );
    expect(back.projectId).toBe(scratch.projectId);
    expect(back.cwd.startsWith(join(dir, "scratch"))).toBe(true);

    // A project thread cannot be promoted; the No project one becomes a project at its folder.
    const projectThread = await createThread(project.id);
    const refused = await call
      .value((c) => c("projects.createFromThread", { threadId: projectThread }))
      .catch((e) => e);
    expect(refused._tag).toBe("OrchestrationDispatchCommandError");
    const promoted: any = await call.value((c) => c("projects.createFromThread", { threadId: launched.threadId }));
    const created = store.projects.get(promoted.projectId)!;
    expect(created.workspaceRoot).toBe(back.cwd);
    expect(created.title).toBe("Try a parser");
    expect(store.threads.get(launched.threadId)!.projectId).toBe(promoted.projectId);
    expect(store.threads.get(launched.threadId)!.worktreePath).toBeNull();
    expect(folder.length).toBeGreaterThan(0);
  });

  test("launchThread creates a thread with its first message, and resumes on reuse", async () => {
    const project: any = await createProject();
    const launch = (threadId?: string) =>
      call.value((c) =>
        c("orchestration.launchThread", {
          commandId: id("cmd"),
          ...(threadId ? { threadId, reuseExistingThread: true } : {}),
          projectId: project.id,
          title: "Launched",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: "hi", attachments: [] },
        } as never),
      );
    const first: any = await launch();
    expect(first.resumed).toBe(false);
    expect(first.projection.turnItems[0].text).toBe("hi");
    await dispatcher.idle();
    const again: any = await launch(first.threadId);
    expect(again.resumed).toBe(true);
    expect(again.projection.runs.map((r: any) => r.status)).toEqual(["completed"]);
  });

  test("launchThread in a new worktree: branch, folder, setup stream and rename", async () => {
    const repo = join(dir, `wt-repo-${++n}`);
    mkdirSync(repo, { recursive: true });
    const sh = (args: string[], cwd = repo) => Bun.spawnSync(["git", ...args], { cwd }).stdout.toString().trim();
    sh(["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    sh(["add", "."]);
    sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    const project: any = await createProject(id("project"), repo);
    const result: any = await call.value((c) =>
      c("orchestration.launchThread", {
        commandId: id("cmd"),
        projectId: project.id,
        title: "Worktree",
        modelSelection: MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        initialMessage: { text: "add a greeting", attachments: [] },
      } as never),
    );
    const thread = store.threads.get(result.threadId)!;
    expect(thread.worktreePath!.startsWith(join(dir, "worktrees", "wt-repo-"))).toBe(true);
    expect(existsSync(join(thread.worktreePath!, "a.txt"))).toBe(true);
    const setup: any = await call.value((c) =>
      c("subscribeWorktreeSetup", { threadId: result.threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map((a) => Array.from(a as Iterable<unknown>)[0])),
    );
    expect(setup.phase).toBe("done");
    expect(setup.stages.map((s: any) => s.status)).toEqual(["skipped", "done", "skipped", "skipped", "done"]);
    // The temporary openseek/<hex> branch is renamed from the first message.
    for (let i = 0; i < 50 && store.threads.get(result.threadId)!.branch?.startsWith("openseek/"); i++) await Bun.sleep(20);
    expect(store.threads.get(result.threadId)!.branch).toBe("feat/add-greeting");
    expect(sh(["branch", "--show-current"], thread.worktreePath!)).toBe("feat/add-greeting");
    await dispatcher.idle();
    expect(runner.calls.at(-1)!.cwd).toBe(thread.worktreePath!);

    const bad: any = await call
      .value((c) =>
        c("orchestration.launchThread", {
          commandId: id("cmd"),
          projectId: project.id,
          title: "Bad",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "no-such-branch" },
        } as never),
      )
      .catch((error) => error);
    expect(bad._tag).toBe("OrchestrationV2ThreadLaunchError");
    expect(await call.value((c) => c("workspace.taskFolder", { worktreePath: thread.worktreePath! }))).toEqual({ taskFolder: null });
    expect(await call.value((c) => c("workspace.layoutCommands", { projectId: project.id }))).toEqual({ commands: [] });
  });

  test("tool calls interleave with text as upstream turn items", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.script = (request) => {
      request.onText("Let me look.");
      request.onToolCall?.({ id: "c1", name: "bash", input: { command: "ls" } });
      request.onToolResult?.({ id: "c1", name: "bash", result: { kind: "text", text: "a.txt\n" } });
      request.onToolCall?.({ id: "c2", name: "edit", input: { path: "a.txt", old_string: "x", new_string: "y" } });
      request.onToolResult?.({
        id: "c2",
        name: "edit",
        result: { kind: "diff", path: "a.txt", before: "x\nz", after: "y\nz" },
      });
      request.onToolCall?.({ id: "c3", name: "grep", input: { pattern: "q" } });
      request.onToolResult?.({ id: "c3", name: "grep", result: { kind: "error", message: "no match" } });
      request.onText("Done.");
    };
    await send(threadId, "go");
    await dispatcher.idle();
    const items = store.threads.get(threadId)!.items;
    expect(items.map((i) => i.type)).toEqual([
      "user_message",
      "assistant_message",
      "command_execution",
      "file_change",
      "dynamic_tool",
      "assistant_message",
    ]);
    expect(items[2]).toMatchObject({ input: "ls", output: "a.txt\n", status: "completed" });
    expect(items[3]).toMatchObject({ fileName: "a.txt", additions: 1, deletions: 1, status: "completed" });
    expect(items[4]).toMatchObject({ toolName: "grep", status: "failed" });
    expect(items[5]).toMatchObject({ text: "Done.", streaming: false, status: "completed" });
    expect(items.map((i) => i.ordinal)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("a finished MCP app tool gets its app output; app notes reach the next turn", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    const seen: string[] = [];
    dispatcher.setToolResultDecorator(async (_threadId, item) =>
      item.toolName === "demo.show" ? { t3McpApp: { attachmentId: "a-html" }, result: { content: [] } } : null,
    );
    runner.script = (request) => {
      seen.push(request.text);
      request.onToolCall?.({ id: "m1", name: "mcp", input: { server: "demo", tool: "show", args: { q: 1 } } });
      request.onToolResult?.({ id: "m1", name: "mcp", result: { kind: "text", text: "shown" } });
    };
    await send(threadId, "show it");
    await dispatcher.idle();
    await Bun.sleep(10);
    const doc = store.threads.get(threadId)!;
    const tool = doc.items.find((item) => item.type === "dynamic_tool")!;
    expect(tool).toMatchObject({ toolName: "demo.show", input: { q: 1 }, output: { t3McpApp: { attachmentId: "a-html" } } });
    doc.mcpAppContext = { [String(tool.id)]: { server: "demo", tool: "show", text: "picked B", updatedAt: "2026-12-08T00:00:00.000Z" } };
    await send(threadId, "next");
    await dispatcher.idle();
    expect(seen[1]).toStartWith('<app_context key="mcp_app_');
    expect(seen[1]).toContain("picked B\n</app_context>\n\nnext");
  });

  test("the runner's wire state carries into the next run", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.script = (request) => request.onWire?.([...((request.wire as unknown[]) ?? []), request.text]);
    await send(threadId, "one");
    await dispatcher.idle();
    await send(threadId, "two");
    await dispatcher.idle();
    expect(runner.calls[1]!.wire).toEqual(["one"]);
    expect(store.threads.get(threadId)!.wire).toEqual(["one", "two"]);
  });

  test("each run is checkpointed and its turn diff is served", async () => {
    const repo = mkdtempSync(join(tmpdir(), "orch2-git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const project: any = await createProject(id("project"), repo);
    const threadId = await createThread(project.id);
    let turn = 0;
    runner.script = () => {
      turn += 1;
      writeFileSync(join(repo, turn === 1 ? "a.txt" : "b.txt"), turn === 1 ? "two\n" : "new\n");
    };
    await send(threadId, "first");
    await dispatcher.idle();
    await send(threadId, "second");
    await dispatcher.idle();

    const doc = store.threads.get(threadId)!;
    expect(doc.checkpoints!.map((c: any) => [c.appRunOrdinal, c.status])).toEqual([
      [null, "ready"],
      [1, "ready"],
      [2, "ready"],
    ]);
    const first: any = await call.value((c) =>
      c("orchestration.getTurnDiff", { threadId, fromTurnCount: 0, toTurnCount: 1 }),
    );
    expect(first.diff).toContain("+two");
    expect(first.diff).not.toContain("b.txt");
    const full: any = await call.value((c) => c("orchestration.getFullThreadDiff", { threadId, toTurnCount: 2 }));
    expect(full.diff).toContain("a.txt");
    expect(full.diff).toContain("+new");
    expect(git("status", "--porcelain")).toContain("b.txt"); // the user's index and tree are untouched
    const missing: any = await call.value((c) =>
      c("orchestration.getTurnDiff", { threadId, fromTurnCount: 2, toTurnCount: 9 }),
    );
    expect(missing.diff).toBe("");
  });

  test("rewinding to a checkpoint discards later turns and, in its own worktree, restores files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "orch2-rewind-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const project: any = await createProject(id("project"), repo);
    const threadId = await createThread(project.id);
    let turn = 0;
    runner.script = (request) => {
      turn += 1;
      writeFileSync(join(repo, turn === 1 ? "a.txt" : "b.txt"), turn === 1 ? "two\n" : "new\n");
      request.onText(`reply ${turn}`);
    };
    await send(threadId, "first");
    await dispatcher.idle();
    await send(threadId, "second");
    await dispatcher.idle();
    const doc = store.threads.get(threadId)!;
    const scopeId = String(doc.checkpoints![0]!.scopeId);
    const turnOne = doc.checkpoints!.find((c: any) => c.appRunOrdinal === 1)!;

    // The project folder is shared with other threads: files stay unless the thread has its own worktree.
    await expect(
      command({ type: "checkpoint.rollback", threadId, scopeId, checkpointId: turnOne.id }),
    ).rejects.toThrow();
    doc.worktreePath = repo;
    await command({ type: "checkpoint.rollback", threadId, scopeId, checkpointId: turnOne.id });
    expect(doc.runs.map((r) => r.status)).toEqual(["completed", "rolled_back"]);
    expect(doc.checkpoints!.map((c: any) => c.status)).toEqual(["ready", "ready", "stale"]);
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
    // The rewound turn leaves the conversation, and clients see where it now ends.
    const [rewound]: any = await call.value((c) =>
      c("orchestration.subscribeThread", { threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(rewound.projection.visibleTurnItems.map((v: any) => v.item.text)).toEqual(["first", "reply 1"]);
    expect(rewound.projection.providerThreads[0].lastRunOrdinal).toBe(1);
    expect(await Bun.file(join(repo, "a.txt")).text()).toBe("two\n");

    await send(threadId, "again");
    await dispatcher.idle();
    expect(runner.calls.at(-1)!.history.map((m) => m.text)).toEqual(["first", "reply 1"]);
    expect(doc.checkpoints!.filter((c: any) => c.status !== "stale").map((c: any) => c.appRunOrdinal)).toEqual([null, 1, 3]);

    // Conversation-only rewind to the start works in any folder.
    doc.worktreePath = null;
    await command({ type: "checkpoint.rollback", threadId, scopeId, checkpointId: doc.checkpoints![0]!.id, restoreFiles: false });
    expect(doc.runs.map((r) => r.status)).toEqual(["rolled_back", "rolled_back", "rolled_back"]);
    runner.script = null;
  });

  test("a fork carries its source's conversation up to the fork point", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    await send(threadId, "one", "f-one");
    await dispatcher.idle();
    await send(threadId, "two", "f-two");
    await dispatcher.idle();
    const target = id("thread");
    await command({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      sourceThreadId: threadId,
      targetThreadId: target,
      sourcePoint: { type: "run", runId: "run-f-one" },
    });
    const [first]: any = await call.value((c) =>
      c("orchestration.subscribeThread", { threadId: target }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    const projection = first.projection;
    expect(projection.thread.lineage).toMatchObject({ parentThreadId: threadId, relationshipToParent: "fork" });
    expect(projection.thread.forkedFrom).toEqual({ type: "run", threadId, runId: "run-f-one" });
    expect(projection.visibleTurnItems.map((v: any) => [v.visibility, v.item.text])).toEqual([
      ["inherited", "one"],
      ["inherited", "Hello world"],
    ]);
    expect(projection.thread.title).toBe("New thread fork");
    await send(target, "three");
    await dispatcher.idle();
    expect(runner.calls.at(-1)!.history.map((m) => m.text)).toEqual(["one", "Hello world"]);
    await expect(
      command({ type: "thread.fork", createdBy: "user", creationSource: "web", sourceThreadId: threadId, targetThreadId: target, sourcePoint: { type: "latest_stable" } }),
    ).rejects.toThrow();
  });

  test("merging a fork back hands its conversation to the parent's next turn once", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    await send(threadId, "one", "m-one");
    await dispatcher.idle();
    const fork = id("thread");
    await command({ type: "thread.fork", createdBy: "user", creationSource: "web", sourceThreadId: threadId, targetThreadId: fork, sourcePoint: { type: "run", runId: "run-m-one" } });
    await send(fork, "fork idea", "m-fork");
    await dispatcher.idle();
    const merge = (sourceThreadId: string, targetThreadId: string) =>
      command({ type: "thread.merge_back", createdBy: "user", creationSource: "web", sourceThreadId, targetThreadId, sourcePoint: { type: "run", runId: "run-m-fork" } });
    await expect(merge(threadId, fork)).rejects.toThrow();
    await merge(fork, threadId);
    await send(threadId, "go on");
    await dispatcher.idle();
    const text = runner.calls.at(-1)!.text;
    expect(text).toContain("<context_handoff strategy=\"merge_back\"");
    expect(text).toContain("User: fork idea");
    // Inherited history is not repeated, and the user's own words come last.
    expect(text).not.toContain("User: one");
    expect(text.endsWith("go on")).toBe(true);
    await send(threadId, "again");
    await dispatcher.idle();
    expect(runner.calls.at(-1)!.text).toBe("again");
  });

  test("switching providers sends the next turn to the new agent; detaching drops its session", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    runner.script = (request) => request.onWire?.({ native: { provider: "codex", session: "s1" } });
    await send(threadId, "one");
    await dispatcher.idle();
    const doc = store.threads.get(threadId)!;
    expect(doc.wire).toBeDefined();
    await command({ type: "provider-session.detach", threadId, providerSessionId: `${threadId}-session` });
    expect(doc.wire).toBeUndefined();
    await command({ type: "provider.switch", threadId, modelSelection: { instanceId: "codex", model: "gpt-5.2" } });
    await send(threadId, "two");
    await dispatcher.idle();
    expect(runner.calls.at(-1)!.providerInstanceId).toBe("codex");
    expect(runner.calls.at(-1)!.history.map((m) => m.text)).toEqual(["one"]);
    runner.script = null;
  });

  test("no older settled threads and no prompt suggestion yet", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    const page = await call.value((c) =>
      c("orchestration.getOlderSettledThreads", { before: { settledAt: new Date().toISOString(), threadId }, limit: 0 }),
    );
    expect(page).toMatchObject({ threads: [], counts: [] });
    expect(
      await call.value((c) =>
        c("orchestration.subscribePromptSuggestion", { threadId }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
      ),
    ).toEqual([null]);
  });

  test("thread titles, worktree threads and force stop", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    expect(await call.value((c) => c("orchestration.getThreadTitles", { threadIds: [threadId, "nope"] }))).toEqual({
      [threadId]: "New thread",
    });
    expect(
      await call.value((c) => c("orchestration.getWorktreeThreadIds", { worktreePath: "/nowhere" })),
    ).toEqual({ threadIds: [] });
    expect(await call.value((c) => c("orchestration.forceStopThread", { threadId }))).toEqual({
      outcome: "killed",
      sharedWithThreadIds: [],
    });
  });

  test("a message's attachments reach its item and the runner", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    const attachment = { type: "image", id: "pending-1", name: "x.png", mimeType: "image/png", sizeBytes: 3 };
    await call.value((c) =>
      c("orchestration.dispatchCommand", {
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: id("cmd"),
        threadId,
        messageId: id("msg"),
        text: "see",
        attachments: [attachment],
        dispatchMode: { type: "queue_after_active" },
      }),
    );
    await dispatcher.idle();
    expect(runner.calls[0]!.attachments).toEqual([attachment]);
    const user = store.threads.get(threadId)!.items.find((i) => i.type === "user_message")!;
    expect(user.attachments).toEqual([attachment]);
  });

  test("claimed uploads get new ids, and the message context follows them", async () => {
    const project: any = await createProject();
    const threadId = await createThread(project.id);
    const own = new Dispatcher(store, runner, undefined, (_thread, sent) =>
      sent.map((a) => ({ ...a, id: `claimed-${String(a.id)}` })),
    );
    await own.dispatch({
      type: "message.dispatch",
      commandId: id("cmd"),
      threadId,
      messageId: id("msg"),
      text: "see",
      attachments: [{ type: "file", id: "pending-a", name: "a.txt", mimeType: "text/plain", sizeBytes: 1 }],
      context: {
        version: 1,
        records: [
          { version: 1, contextId: "file_1", label: "a.txt", kind: "file", attachmentId: "pending-a", name: "a.txt", mimeType: "text/plain", sizeBytes: 1 },
        ],
      },
    } as never);
    await own.idle();
    const user = store.threads.get(threadId)!.items.find((i) => i.type === "user_message")!;
    expect((user.attachments as any)[0].id).toBe("claimed-pending-a");
    expect((user.context as any).records[0].attachmentId).toBe("claimed-pending-a");
  });

  test("createNew makes a committed starter repository as a project; folders list and scan", async () => {
    const created: any = await call.value((c) => c("projects.createNew", { name: "My Café App" }));
    expect(created.workspaceRoot).toBe(join(dir, "projects", "my-cafe-app"));
    const again: any = await call.value((c) => c("projects.createNew", { name: "My Café App" }));
    expect(again.workspaceRoot).toBe(join(dir, "projects", "my-cafe-app-2"));
    expect(store.projects.get(created.projectId)!.title).toBe("My Café App");
    const log = execFileSync("git", ["log", "--format=%s"], { cwd: created.workspaceRoot, encoding: "utf8" });
    // Commits need a git identity; without one the folder is kept and the error reported.
    expect(created.commitError === undefined ? log.trim() : "Initial commit").toBe("Initial commit");

    const listed: any = await call.value((c) => c("workspace.listFolders", { projectId: created.projectId }));
    expect(listed.folders).toEqual([
      { name: "my-cafe-app", path: created.workspaceRoot, state: "git", discovered: true, hasCommits: created.commitError === undefined },
    ]);
    const scan: any = await call.value((c) => c("workspace.scanFolders", { workspaceRoot: join(dir, "projects") }));
    expect(scan.isGitRepository).toBe(false);
    expect(scan.folders.map((f: any) => [f.name, f.source])).toEqual([
      ["my-cafe-app", "child"],
      ["my-cafe-app-2", "child"],
    ]);
  });

  test("a Git URL clone adds the project at once and reports progress to done", async () => {
    const source = mkdtempSync(join(tmpdir(), "orch2-src-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8" });
    g("init", "-q", "-b", "main");
    writeFileSync(join(source, "x.txt"), "x\n");
    g("-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
    const destination = join(dir, "clones", "copy");
    const lists: any[][] = [];
    const fiber = Effect.runFork(
      Effect.promise(() =>
        call.value(
          (c) => c("subscribeProjectClones", {}).pipe(Stream.runForEach((list: any) => Effect.sync(() => lists.push(list)))),
          "30 seconds",
        ),
      ),
    );
    const started: any = await call.value((c) =>
      c("projectClone.start", {
        projectId: "p-clone",
        title: "copy",
        createdAt: new Date().toISOString(),
        remoteUrl: source,
        destinationPath: destination,
      }),
    );
    expect(started).toEqual({ projectId: "p-clone", cwd: destination, remoteUrl: source, repository: null });
    expect(store.projects.get("p-clone")!.workspaceRoot).toBe(destination);
    for (let i = 0; i < 100 && lists.at(-1)?.[0]?.phase !== "done"; i += 1) await Bun.sleep(20);
    expect(lists.at(-1)![0]).toMatchObject({ projectId: "p-clone", phase: "done", percent: 100 });
    expect(execFileSync("git", ["log", "--format=%s"], { cwd: destination, encoding: "utf8" }).trim()).toBe("x");
    await expect(
      call.value((c) =>
        c("projectClone.start", { projectId: "p-2", title: "c", createdAt: new Date().toISOString(), remoteUrl: source, destinationPath: destination }),
      ),
    ).rejects.toMatchObject({ _tag: "SourceControlRepositoryError" });
    await Effect.runPromise(Fiber.interrupt(fiber));
  });
});
