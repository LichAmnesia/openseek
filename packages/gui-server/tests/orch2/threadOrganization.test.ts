import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { GitCheckpointer } from "../../src/orch2/checkpoints.ts";
import { Dispatcher, type TurnRunner } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore, type ThreadDoc } from "../../src/orch2/store.ts";
import { autoSettleAt } from "../../src/orch2/threadOrganization.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { rpc } from "../rpc/harness.ts";

const dir = mkdtempSync(join(tmpdir(), "orch2-org-"));
const info = { environmentId: "env-org", label: "T", serverVersion: "0.1.14", cwd: dir };
const runner: TurnRunner = { run: async () => ({ status: "completed" as const }) };
const store = new OrchStore();
const checkpointer = new GitCheckpointer();
const dispatcher = new Dispatcher(store, runner, checkpointer);
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: {
    ...bootHandlers(info),
    ...orch2Handlers(store, dispatcher, {
      scratchRoot: join(dir, "scratch"),
      projectsRoot: join(dir, "projects"),
      checkpointer,
      worktreesRoot: join(dir, "worktrees"),
    }),
  },
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;
const dispatch = (command: Record<string, unknown>) =>
  call.value((c) => c("orchestration.dispatchCommand", { commandId: id("cmd"), ...command } as never));
const shellThread = async (threadId: string): Promise<any> => {
  const [snapshot]: any = await call.value((c) =>
    c("orchestration.subscribeShell", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
  );
  return snapshot.snapshot.threads.find((t: any) => t.id === threadId);
};

async function newThread(): Promise<string> {
  const projectId = id("project");
  await call.value((c) =>
    c("projects.mutate", { type: "project.create", commandId: id("cmd"), projectId, title: "Demo", workspaceRoot: dir } as never),
  );
  const threadId = id("thread");
  await dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    threadId,
    projectId,
    title: "New thread",
    modelSelection: { instanceId: "openseek", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  return threadId;
}

describe("sidebar organization commands", () => {
  test("settle, unsettle, pin and reorder show in the shell", async () => {
    const threadId = await newThread();
    await dispatch({ type: "thread.settle", threadId });
    let shell = await shellThread(threadId);
    expect(shell.settledOverride).toBe("settled");
    expect(shell.settledAt).not.toBeNull();

    await dispatch({ type: "thread.pin", threadId, orderKey: "a0" });
    shell = await shellThread(threadId);
    expect(shell).toMatchObject({ settledOverride: "active", settledAt: null, pinOrderKey: "a0" });
    expect(shell.pinnedAt).not.toBeNull();

    await dispatch({ type: "thread.pin.reorder", threadId, orderKey: "a5" });
    await dispatch({ type: "thread.tag.set", threadId, tag: "important", tagged: true });
    shell = await shellThread(threadId);
    expect(shell.pinOrderKey).toBe("a5");
    expect(shell.tags).toEqual(["important"]);

    await dispatch({ type: "thread.settle", threadId });
    shell = await shellThread(threadId);
    expect(shell).toMatchObject({ settledOverride: "settled", pinnedAt: null, pinOrderKey: null });

    await dispatch({ type: "thread.unsettle", threadId, reason: "user" });
    expect((await shellThread(threadId)).settledOverride).toBe("active");
  });

  test("snooze needs a future wake time and unsnooze clears it", async () => {
    const threadId = await newThread();
    const past: any = await dispatch({ type: "thread.snooze", threadId, snoozedUntil: "2020-01-01T00:00:00.000Z" }).catch((e) => e);
    expect(past._tag).toBe("OrchestrationV2DispatchCommandError");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await dispatch({ type: "thread.snooze", threadId, snoozedUntil: until });
    expect((await shellThread(threadId)).snoozedUntil).not.toBeNull();
    await dispatch({ type: "thread.unsnooze", threadId, reason: "user" });
    expect((await shellThread(threadId)).snoozedUntil).toBeNull();
  });

  test("auto settle picks idle threads only", () => {
    const now = Date.parse("2026-12-07T00:00:00.000Z");
    const base = {
      id: "t",
      createdAt: "2026-11-01T00:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      runs: [],
    } as unknown as ThreadDoc;
    expect(autoSettleAt(base, now, 7)).toBe("2026-11-01T00:00:00.000Z");
    expect(autoSettleAt(base, now, null)).toBeNull();
    expect(autoSettleAt({ ...base, pinnedAt: "2026-11-02T00:00:00.000Z" }, now, 7)).toBeNull();
    expect(autoSettleAt({ ...base, autoSettleDisabledAt: "2026-11-02T00:00:00.000Z" }, now, 7)).toBeNull();
    expect(autoSettleAt({ ...base, settledOverride: "active" }, now, 7)).toBeNull();
    const recent = { requestedAt: "2026-12-05T00:00:00.000Z", startedAt: null, completedAt: null, status: "completed" };
    expect(autoSettleAt({ ...base, runs: [recent] } as never, now, 7)).toBeNull();
    expect(autoSettleAt({ ...base, runs: [{ ...recent, requestedAt: "2026-11-02T00:00:00.000Z", status: "running" }] } as never, now, 7)).toBeNull();
  });
});

describe("thread tool overrides", () => {
  test("thread.tool-overrides.set stores the switches and the shell shows them", async () => {
    const threadId = await newThread();
    await dispatch({ type: "thread.tool-overrides.set", threadId, toolOverrides: { mcpServers: { echo: false } } });
    expect(store.threads.get(threadId)?.toolOverrides).toEqual({ mcpServers: { echo: false } });
    expect((await shellThread(threadId)).toolOverrides).toEqual({ mcpServers: { echo: false } });
  });
});
