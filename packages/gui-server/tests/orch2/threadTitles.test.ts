import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner } from "../../src/orch2/dispatcher.ts";
import { OrchStore, threadShell } from "../../src/orch2/store.ts";
import { generateThreadTitle } from "../../src/orch2/threadTitles.ts";

const dir = mkdtempSync(join(tmpdir(), "orch2-titles-"));
const runner: TurnRunner = { run: async (request) => (request.onText("ok"), { status: "completed" as const }) };

function setup() {
  const store = new OrchStore();
  const dispatcher = new Dispatcher(store, runner);
  const prompts: string[] = [];
  let answer: string | null = '{"title": "Sticky Checkout Button", "needsRefinement": false}';
  dispatcher.setTitleGenerator((_doc, request) =>
    generateThreadTitle(async (prompt) => (prompts.push(prompt), answer), request),
  );
  let n = 0;
  const cmd = (command: Record<string, unknown>) =>
    dispatcher.dispatch({ commandId: `c${++n}`, ...command } as never);
  return { store, dispatcher, prompts, cmd, setAnswer: (value: string | null) => (answer = value) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function newThread(cmd: (c: Record<string, unknown>) => Promise<unknown>, title = "New thread") {
  await cmd({ type: "project.create", projectId: "p1", title: "Shop", workspaceRoot: dir }).catch(() => {});
  await cmd({
    type: "thread.create",
    threadId: "t1",
    projectId: "p1",
    title,
    modelSelection: { instanceId: "openseek", model: "m" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: dir,
    createdBy: "user",
    creationSource: "web",
  });
}

describe("thread titles", () => {
  test("the first message titles the thread; later ones do not", async () => {
    const { store, prompts, cmd } = setup();
    store.projects.set("p1", { id: "p1", title: "Shop", workspaceRoot: dir, deletedAt: null } as never);
    await newThread(cmd);
    await cmd({ type: "message.dispatch", threadId: "t1", messageId: "m1", text: "make the checkout button sticky on phones", attachments: [], createdBy: "user", titleSeed: "make the checkout button…", dispatchMode: { type: "queue_after_active" } });
    const doc = store.threads.get("t1")!;
    expect(doc.title).toBe("make the checkout button…");
    expect(threadShell(doc).titleRegeneration).toMatchObject({ requestId: "c3" });
    await settle();
    expect(doc.title).toBe("Sticky Checkout Button");
    expect(threadShell(doc).titleRegeneration).toBeNull();
    expect(threadShell(doc).lastTitleRegeneration).toMatchObject({ status: "renamed", requestId: "c3" });
    expect(prompts[0]).toContain("OpenSeek thread");
    expect(prompts[0]).toContain("make the checkout button sticky on phones");
    await cmd({ type: "message.dispatch", threadId: "t1", messageId: "m2", text: "and a shadow", attachments: [], createdBy: "user", dispatchMode: { type: "queue_after_active" } });
    await settle();
    expect(prompts).toHaveLength(1);
  });

  test("a rename sticks; regenerate asks again with the whole thread", async () => {
    const { store, prompts, cmd, setAnswer } = setup();
    store.projects.set("p1", { id: "p1", title: "Shop", workspaceRoot: dir, deletedAt: null } as never);
    await newThread(cmd);
    await cmd({ type: "thread.metadata.update", threadId: "t1", title: "My name" });
    await cmd({ type: "message.dispatch", threadId: "t1", messageId: "m1", text: "hello there", attachments: [], createdBy: "user", dispatchMode: { type: "queue_after_active" } });
    await settle();
    const doc = store.threads.get("t1")!;
    expect(doc.title).toBe("My name");
    expect(prompts).toHaveLength(0);

    setAnswer('{"title": "Greeting Check"}');
    await cmd({ type: "thread.metadata.update", threadId: "t1", regenerateTitle: true });
    await settle();
    expect(doc.title).toBe("Greeting Check");
    expect(prompts[0]).toContain("Regenerate the title");
    expect(doc.lastTitleRegeneration).toMatchObject({ status: "renamed" });

    setAnswer(null);
    await cmd({ type: "thread.metadata.update", threadId: "t1", regenerateTitle: true });
    await settle();
    expect(doc.lastTitleRegeneration).toMatchObject({ status: "unchanged" });
    expect(doc.title).toBe("Greeting Check");
  });
});
