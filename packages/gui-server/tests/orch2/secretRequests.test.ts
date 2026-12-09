import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Dispatcher, type TurnRunner, type TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { SecretRequestError, SecretRequests } from "../../src/orch2/secretRequests.ts";
import { OrchStore } from "../../src/orch2/store.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-secrets-"));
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
let secrets: SecretRequests;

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

const card = (threadId: string) => store.threads.get(threadId)!.items.find((item) => item.type === "secret_request")!;

beforeEach(() => {
  store = new OrchStore(join(dir, `${id("db")}.sqlite`));
  dispatcher = new Dispatcher(store, new HeldRunner());
  secrets = new SecretRequests({ store, filesDir: join(dir, id("files")) });
});

describe("secret requests", () => {
  test("a saved value becomes a one-use ref and never enters the thread", async () => {
    const threadId = await runningThread();
    const asked = secrets.ask(threadId, { label: "Token", reason: "For the demo" });
    await until(() => card(threadId) !== undefined);
    expect(card(threadId)).toMatchObject({ type: "secret_request", label: "Token", secretStatus: "pending" });
    secrets.answer({ threadId, turnItemId: String(card(threadId).id), answer: { type: "save", secret: "s3cret" } });
    const result = (await asked) as { status: string; secretRef: string };
    expect(result.status).toBe("saved");
    expect(result.secretRef).toMatch(/^secret-ref:[0-9a-f]{32}$/);
    expect(card(threadId).secretStatus).toBe("saved");
    expect(JSON.stringify(store.threads.get(threadId))).not.toContain("s3cret");
    expect(secrets.consume(result.secretRef)).toBe("s3cret");
    expect(() => secrets.consume(result.secretRef)).toThrow(SecretRequestError);
  });

  test("a file delivery writes owner-only files, one per field", async () => {
    const threadId = await runningThread();
    const asked = secrets.ask(threadId, {
      label: "Sign in",
      reason: "Device login",
      fields: [
        { name: "email", label: "Email", secret: false },
        { name: "password", label: "Password" },
      ],
    });
    await until(() => card(threadId) !== undefined);
    const turnItemId = String(card(threadId).id);
    expect(() =>
      secrets.answer({ threadId, turnItemId, answer: { type: "save", values: { email: "a@b.c" } } }),
    ).toThrow("asks for different values");
    secrets.answer({ threadId, turnItemId, answer: { type: "save", values: { email: "a@b.c", password: "pw" } } });
    const { files } = (await asked) as { files: Record<string, string> };
    expect(readFileSync(files.password!, "utf8")).toBe("pw");
    expect(statSync(files.password!).mode & 0o777).toBe(0o600);
    expect(() => secrets.answer({ threadId, turnItemId, answer: { type: "decline" } })).toThrow("already answered");
  });

  test("declining, and the run ending, close the card", async () => {
    const threadId = await runningThread();
    const declined = secrets.ask(threadId, { label: "Token", reason: "x" });
    await until(() => card(threadId) !== undefined);
    secrets.answer({ threadId, turnItemId: String(card(threadId).id), answer: { type: "decline" } });
    expect(await declined).toMatchObject({ status: "declined" });
    expect(card(threadId).secretStatus).toBe("declined");

    const other = await runningThread();
    const cancelled = secrets.ask(other, { label: "Token", reason: "x" });
    await until(() => card(other) !== undefined);
    await dispatcher.dispatch({ type: "thread.stop", commandId: id("cmd"), threadId: other } as never);
    expect(await cancelled).toMatchObject({ status: "cancelled" });
  });

  test("no card without a running turn", async () => {
    expect(() => secrets.ask("missing", { label: "Token", reason: "x" })).toThrow("agent that asked has stopped");
  });
});
