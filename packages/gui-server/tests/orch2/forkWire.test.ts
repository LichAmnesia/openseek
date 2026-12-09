import { expect, test } from "bun:test";

import { OrchStore, type ThreadDoc } from "../../src/orch2/store.ts";
import { forkThread } from "../../src/orch2/threadRewind.ts";

const run = (id: string, ordinal: number) =>
  ({ id, ordinal, status: "completed", startedAt: "2026-12-09T00:00:00Z" }) as never;

const source = (wire: unknown): ThreadDoc =>
  ({
    id: "src",
    projectId: "p",
    title: "Add sub",
    providerInstanceId: "openseek",
    modelSelection: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "",
    updatedAt: "",
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    lastVisitedAt: null,
    runs: [run("r1", 1), run("r2", 2)],
    items: [],
    wire,
  }) as unknown as ThreadDoc;

const fork = (doc: ThreadDoc, point: unknown) => {
  const store = new OrchStore();
  store.threads.set(doc.id, doc);
  const result = forkThread(store, { sourceThreadId: "src", targetThreadId: "f", sourcePoint: point } as never, "now");
  if ("error" in result) throw new Error(result.error);
  return result.doc;
};

const toolCalls = [{ role: "user", content: [] }, { role: "assistant", content: [{ type: "tool-call" }] }];

test("a fork from the latest response keeps OpenSeek's tool calls", () => {
  const doc = fork(source(toolCalls), { type: "latest_stable" });
  expect(doc.wire).toEqual(toolCalls);
  expect(doc.wire).not.toBe(toolCalls);
});

test("a fork from an earlier response, or of a Claude/Codex session, starts from the transcript", () => {
  expect(fork(source(toolCalls), { type: "run", runId: "r1" }).wire).toBeUndefined();
  expect(fork(source({ native: { provider: "claude", session: "s" } }), { type: "latest_stable" }).wire).toBeUndefined();
});
