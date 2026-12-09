import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { UserQuestions } from "../../src/orch2/userQuestions.ts";
import { OrchStore } from "../../src/orch2/store.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-questions-"));
let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;

/** Holds every run open until it is stopped, as an agent waiting on a card is. */
class HeldRunner implements TurnRunner {
  async run(request: TurnRunRequest) {
    await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()));
    return { status: "cancelled" as const };
  }
}

let store: OrchStore;
let dispatcher: Dispatcher;
let questions: UserQuestions;

const until = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function runningThread() {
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
    title: "Agent",
    modelSelection: { instanceId: "openseek", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    initialMessage: { messageId: id("msg"), text: "go", attachments: [] },
  });
  await until(() => store.threads.get(threadId)?.runs[0]?.status === "running");
  return threadId;
}

const card = (threadId: string) => store.threads.get(threadId)!.items.find((item) => item.type === "user_input_request")!;
const request = (threadId: string) => store.threads.get(threadId)!.runtimeRequests!.find((r) => r.kind === "user_input")!;
const ASK = [
  {
    header: "Color",
    question: "Which color?",
    options: [
      { label: "Red", description: "Warm" },
      { label: "Blue", description: "Cool" },
    ],
  },
];

beforeEach(() => {
  store = new OrchStore(join(dir, `${id("db")}.sqlite`));
  dispatcher = new Dispatcher(store, new HeldRunner());
  questions = new UserQuestions({ store });
  dispatcher.setUserInput(questions);
});

describe("user questions", () => {
  test("the card waits for runtime-request.respond and the answers reach the agent", async () => {
    const threadId = await runningThread();
    const asked = questions.ask(threadId, ASK);
    await until(() => card(threadId) !== undefined);
    expect(card(threadId)).toMatchObject({ type: "user_input_request", questions: [{ id: "q1", header: "Color" }] });
    expect(request(threadId)).toMatchObject({ status: "pending", kind: "user_input" });
    expect(store.threads.get(threadId)!.runs[0]!.status).toBe("waiting");
    await dispatcher.dispatch({
      type: "runtime-request.respond",
      commandId: id("cmd"),
      threadId,
      requestId: request(threadId).id,
      answers: { q1: "Blue" },
    } as never);
    expect(await asked).toEqual({ status: "answered", answers: { q1: "Blue" } });
    expect(request(threadId)).toMatchObject({ status: "resolved", answers: { q1: "Blue" } });
    expect(card(threadId).status).toBe("completed");
    expect(store.threads.get(threadId)!.runs[0]!.status).toBe("running");
  });

  test("dismissing or stopping ends the wait without answers", async () => {
    const threadId = await runningThread();
    const dismissed = questions.ask(threadId, ASK);
    await until(() => card(threadId) !== undefined);
    await dispatcher.dispatch({
      type: "thread.user-input.dismiss",
      commandId: id("cmd"),
      threadId,
      requestId: request(threadId).id,
    } as never);
    expect(await dismissed).toMatchObject({ status: "dismissed" });
    const other = await runningThread();
    const cancelled = questions.ask(other, ASK);
    await until(() => card(other) !== undefined);
    await dispatcher.dispatch({ type: "thread.stop", commandId: id("cmd"), threadId: other } as never);
    expect(await cancelled).toMatchObject({ status: "cancelled" });
    expect(request(other).status).toBe("cancelled");
  });

  test("files attached to an answer reach the agent as paths and stay on the card", async () => {
    const threadId = await runningThread();
    const local = new UserQuestions({ store, attachmentPath: (attachmentId) => `/files/${attachmentId}` });
    dispatcher.setUserInput(local);
    const asked = local.ask(threadId, ASK);
    await until(() => card(threadId) !== undefined);
    const file = { type: "file", id: "att-1", name: "notes.txt", mimeType: "text/plain", sizeBytes: 3 };
    await dispatcher.dispatch({
      type: "runtime-request.respond",
      commandId: id("cmd"),
      threadId,
      requestId: request(threadId).id,
      answers: { q1: "Red" },
      attachmentsByQuestionId: { q1: [file] },
    } as never);
    expect(await asked).toEqual({
      status: "answered",
      answers: { q1: "Red" },
      attachments: { q1: [{ name: "notes.txt", mimeType: "text/plain", path: "/files/att-1" }] },
    });
    expect(card(threadId).questionAnswer).toMatchObject({ answers: { q1: "Red" }, attachmentsByQuestionId: { q1: [file] } });
  });

  test("no card without a running turn", async () => {
    await expect(questions.ask("missing", ASK)).rejects.toThrow("no running turn");
  });
});
