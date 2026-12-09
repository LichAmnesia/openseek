import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { GOAL_COMPLETE, MAX_GOAL_CHECKS } from "../../src/orch2/goals.ts";
import { OrchStore } from "../../src/orch2/store.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-goals-"));
let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;

/** Replies from a script, one reply per run, and records what each run was asked. */
class ScriptedRunner implements TurnRunner {
  readonly asked: string[] = [];
  constructor(private readonly replies: string[]) {}
  async run(request: TurnRunRequest) {
    this.asked.push(request.text);
    request.onText(this.replies.shift() ?? "still working");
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

async function thread(runner: TurnRunner) {
  const store = new OrchStore(join(dir, `${id("db")}.sqlite`));
  const dispatcher = new Dispatcher(store, runner);
  const threadId = id("thread");
  const projectId = id("project");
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
  await dispatcher.dispatch({
    type: "thread.create",
    commandId: id("cmd"),
    threadId,
    projectId,
    title: "Goal",
    modelSelection: { instanceId: "openseek", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  const send = (text: string) =>
    dispatcher.dispatch({ type: "message.dispatch", commandId: id("cmd"), threadId, messageId: id("msg"), text, attachments: [] });
  const doc = () => store.threads.get(threadId)!;
  const settled = () => doc().runs.every((run) => run.status !== "queued" && run.status !== "running");
  return { send, doc, settled };
}

describe("goals", () => {
  test("the agent is sent on until it reports the goal met", async () => {
    const runner = new ScriptedRunner(["step one", "step two", `all green\n${GOAL_COMPLETE}`]);
    const { send, doc, settled } = await thread(runner);
    await send("/goal all tests pass");
    await until(() => doc().goal?.status === "complete" && settled());
    expect(runner.asked).toHaveLength(3);
    expect(runner.asked[0]).toContain("Goal: all tests pass");
    expect(runner.asked[1]).toContain("Continue working toward the goal: all tests pass");
    expect(doc().goal).toMatchObject({ objective: "all tests pass", status: "complete", checks: 3 });
    const notices = doc().items.filter((item) => item.type === "user_message" && item.createdBy === "agent");
    expect(notices).toHaveLength(2);
  });

  test("blocked, pause, resume, show and clear", async () => {
    const runner = new ScriptedRunner(["GOAL BLOCKED: need the API key", "done GOAL COMPLETE"]);
    const { send, doc, settled } = await thread(runner);
    await send("/goal ship it");
    await until(() => doc().goal?.status === "blocked" && settled());
    expect(doc().goal?.lastCheck).toBe("need the API key");
    await send("/goal");
    await send("/goal resume");
    await until(() => doc().goal?.status === "complete" && settled());
    // `/goal` alone shows the goal: no run asked the agent anything.
    expect(runner.asked).toHaveLength(2);
    await send("/goal clear");
    expect(doc().goal).toBeNull();
  });

  test("a goal stops on its budget", async () => {
    const runner = new ScriptedRunner([]);
    const { send, doc, settled } = await thread(runner);
    await send("/goal never done");
    await until(() => doc().goal?.status === "budget_limited" && settled(), 20_000);
    expect(runner.asked).toHaveLength(MAX_GOAL_CHECKS);
  });
});
