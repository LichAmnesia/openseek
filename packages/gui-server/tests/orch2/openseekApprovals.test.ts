import { describe, expect, test } from "bun:test";

import type { ApprovalAsk, ApprovalDecision } from "../../src/orch2/dispatcher.ts";
import { openseekBackend } from "../../src/orch2/openseek.ts";
import { approvalAsk, openseekApprovalHook } from "../../src/orch2/openseekApprovals.ts";

const asker = (decisions: ApprovalDecision[]) => {
  const asks: ApprovalAsk[] = [];
  return {
    asks,
    request: async (ask: ApprovalAsk) => {
      asks.push(ask);
      return decisions.shift() ?? "decline";
    },
  };
};

describe("openseekApprovalHook", () => {
  test("full access and auto never ask", () => {
    expect(openseekApprovalHook("full-access", asker([]).request)).toBeUndefined();
    expect(openseekApprovalHook("auto", asker([]).request)).toBeUndefined();
  });

  test("supervised asks before writes and commands", async () => {
    const a = asker(["accept", "decline"]);
    const hook = openseekApprovalHook("approval-required", a.request)!;
    expect(await hook({ name: "write", input: { path: "src/a.ts" } })).toBe(true);
    expect(await hook({ name: "bash", input: { command: "rm -rf build" } })).toBe(false);
    expect(a.asks).toEqual([
      { kind: "file-change", prompt: "src/a.ts", reason: "write" },
      { kind: "command", prompt: "rm -rf build" },
    ]);
  });

  test("accept for session covers later calls of that kind", async () => {
    const a = asker(["acceptForSession"]);
    const hook = openseekApprovalHook("approval-required", a.request)!;
    expect(await hook({ name: "bash", input: { command: "ls" } })).toBe(true);
    expect(await hook({ name: "bash", input: { command: "pwd" } })).toBe(true);
    expect(a.asks.length).toBe(1);
  });

  test("auto-accept edits only asks for commands", async () => {
    const a = asker(["accept"]);
    const hook = openseekApprovalHook("auto-accept-edits", a.request)!;
    expect(await hook({ name: "edit", input: { path: "a.ts" } })).toBe(true);
    expect(await hook({ name: "bash", input: { command: "npm test" } })).toBe(true);
    expect(a.asks.map((x) => x.kind)).toEqual(["command"]);
  });

  test("other tools ask as a permission", () => {
    expect(approvalAsk({ name: "agent_spawn", input: {} })).toEqual({ kind: "permission", prompt: "agent_spawn" });
  });
});

test("the OpenSeek runner hands the session the thread's approval hook", async () => {
  let approved: boolean | undefined;
  const a = asker(["decline"]);
  const backend = openseekBackend({
    provider: { id: "vllm", defaultModel: "m", capability: () => ({}) } as never,
    tools: new Map(),
    run: async function* (_state: unknown, opts: { approveToolCall?: (req: unknown) => Promise<boolean> }) {
      approved = await opts.approveToolCall?.({ id: "1", name: "write", input: { path: "x.ts" }, permission: "ask" });
      yield { type: "turn-end" } as never;
    } as never,
  });
  const outcome = await backend.runner.run({
    threadId: "t",
    runId: "r",
    text: "hi",
    model: "m",
    history: [],
    cwd: process.cwd(),
    runtimeMode: "approval-required",
    signal: new AbortController().signal,
    onText: () => {},
    requestApproval: a.request,
  });
  expect(outcome.status).toBe("completed");
  expect(approved).toBe(false);
  expect(a.asks).toEqual([{ kind: "file-change", prompt: "x.ts", reason: "write" }]);
});
