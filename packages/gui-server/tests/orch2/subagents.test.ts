import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { OrchStore, threadShell } from "../../src/orch2/store.ts";
import { linkSubagent } from "../../src/orch2/subagents.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-subagents-"));

/** The parent's run stays open; the child answers at once. */
class Runner implements TurnRunner {
  held = new Set<string>();
  async run(request: TurnRunRequest) {
    if (this.held.has(request.threadId)) {
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()));
      return { status: "cancelled" as const };
    }
    request.onText("4");
    return { status: "completed" as const };
  }
}

const until = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("subagents", () => {
  test("a delegated child lives in its parent's view with a card and its result", async () => {
    const store = new OrchStore(join(dir, "orch.sqlite"));
    const runner = new Runner();
    const dispatcher = new Dispatcher(store, runner);
    const at = new Date().toISOString();
    store.projects.set("p", { id: "p", title: "P", workspaceRoot: dir, defaultModelSelection: null, scripts: [], createdAt: at, updatedAt: at, deletedAt: null });
    const create = (threadId: string, text: string) =>
      dispatcher.dispatch({
        type: "thread.create",
        commandId: crypto.randomUUID(),
        threadId,
        projectId: "p",
        title: threadId,
        modelSelection: { instanceId: "openseek", model: "default" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        initialMessage: { messageId: crypto.randomUUID(), text, attachments: [] },
      });
    runner.held.add("parent");
    await create("parent", "delegate");
    await until(() => store.threads.get("parent")?.runs[0]?.status === "running");
    await create("child", "What is 2+2?");
    linkSubagent(store, {
      parentThreadId: "parent",
      childThreadId: "child",
      taskId: "task-1",
      prompt: "What is 2+2?",
      title: "Sum",
      modelSelection: { instanceId: "openseek", model: "default" },
    });
    expect(threadShell(store.threads.get("child")!).lineage).toEqual({
      parentThreadId: "parent",
      relationshipToParent: "subagent",
      rootThreadId: "parent",
    });
    await until(() => store.threads.get("parent")?.subagents?.[0]?.status === "completed");
    const parent = store.threads.get("parent")!;
    expect(parent.subagents?.[0]).toMatchObject({ childThreadId: "child", result: "4", origin: "app_owned" });
    expect(parent.items.find((item) => item.type === "subagent")).toMatchObject({ childThreadId: "child", result: "4" });
  });
});
