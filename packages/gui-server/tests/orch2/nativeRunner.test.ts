import { describe, expect, test } from "bun:test";

import type { NativeAdapter, NativeSpec, TurnInput, TurnSink } from "../../../cli/src/agent/native/types.ts";
import type { TurnRunRequest } from "../../src/orch2/dispatcher.ts";
import { nativeRunner, routedRunner } from "../../src/orch2/nativeRunner.ts";

function fakeAdapter(log: { spec?: NativeSpec; input?: TurnInput }, script: (sink: TurnSink) => void): (spec: NativeSpec) => NativeAdapter {
  return (spec) => ({
    spec,
    start(input, sink) {
      log.spec = spec;
      log.input = input;
      script(sink);
      return { done: Promise.resolve({ status: "completed", reply: "ok" }), stop: async () => true };
    },
  });
}

const request = (over: Partial<TurnRunRequest> = {}): TurnRunRequest & { seen: any } => {
  const seen = { text: "", tools: [] as string[], results: [] as string[], wire: undefined as unknown };
  return {
    threadId: "t",
    runId: "r",
    providerInstanceId: "claudeAgent",
    text: "Hi",
    model: "default",
    history: [],
    cwd: "/tmp",
    signal: new AbortController().signal,
    onText: (d) => (seen.text += d),
    onToolCall: (c) => seen.tools.push(c.name),
    onToolResult: (r) => seen.results.push(r.result.kind),
    onWire: (w) => (seen.wire = w),
    seen,
    ...over,
  };
};

describe("native runner", () => {
  test("streams the agent's text and tools and keeps its session for the next turn", async () => {
    const log: { spec?: NativeSpec; input?: TurnInput } = {};
    const runner = nativeRunner(
      fakeAdapter(log, (sink) => {
        sink.session("sess-1");
        sink.toolStart("tool-1", "Bash");
        sink.toolEnd("tool-1", false);
        sink.text("Hello");
      }),
    );
    const first = request({ history: [{ role: "user", text: "earlier" }, { role: "assistant", text: "answer" }] });
    expect(await runner.run(first)).toEqual({ status: "completed" });
    expect(log.spec).toEqual({ provider: "claude", agent: "claude", model: null });
    expect(log.input?.session).toBeNull();
    expect(log.input?.text).toContain("User: earlier");
    expect(first.seen).toMatchObject({ text: "Hello", tools: ["bash"], results: ["text"] });
    expect(first.seen.wire).toEqual({ native: { provider: "claude", session: "sess-1" } });

    const second = request({ wire: first.seen.wire, model: "claude-haiku-5-5", history: [{ role: "user", text: "x" }] });
    await runner.run(second);
    expect(log.input?.session).toBe("sess-1");
    expect(log.input?.text).toBe("Hi");
    expect(log.spec?.model).toBe("claude-haiku-5-5");

    // Another agent's session is not resumed.
    await runner.run(request({ providerInstanceId: "codex", wire: first.seen.wire }));
    expect(log.spec?.provider).toBe("codex");
    expect(log.input?.session).toBeNull();
  });

  test("routes only Codex and Claude threads to the agent CLIs", async () => {
    const calls: string[] = [];
    const runner = routedRunner(
      { run: async () => (calls.push("openseek"), { status: "completed" }) },
      { run: async () => (calls.push("native"), { status: "completed" }) },
    );
    await runner.run(request({ providerInstanceId: "openseek" }));
    await runner.run(request({ providerInstanceId: "codex" }));
    expect(calls).toEqual(["openseek", "native"]);
  });
});

describe("native tool display", () => {
  test("maps Claude and Codex tools onto the GUI's command and file rows", async () => {
    const { displayTool } = await import("../../src/orch2/nativeRunner.ts");
    expect(displayTool("Bash", { command: "ls", description: "x" })).toEqual({ name: "bash", input: { command: "ls" } });
    expect(displayTool("Write", { file_path: "a.py", content: "x" })).toEqual({ name: "write", input: { file_path: "a.py" } });
    expect(displayTool("commandExecution", { command: ["bash", "-lc", "ls"] })).toEqual({ name: "bash", input: { command: "bash -lc ls" } });
    expect(displayTool("fileChange", { changes: [{ path: "b.py", kind: "add" }] })).toEqual({ name: "apply_patch", input: { path: "b.py" } });
    expect(displayTool("Read", { file_path: "c" })).toEqual({ name: "Read", input: { file_path: "c" } });
  });
  test("an extra Claude instance runs the claude CLI under its own CLAUDE_CONFIG_DIR", async () => {
    const log: { spec?: NativeSpec; input?: TurnInput } = {};
    const extra = (id: string) =>
      id === "claude_work" ? { provider: "claude" as const, agent: "claude", env: { CLAUDE_CONFIG_DIR: "/homes/work" } } : null;
    const runner = nativeRunner(fakeAdapter(log, () => {}), { PATH: "/bin" }, undefined, undefined, extra);
    await runner.run(request({ providerInstanceId: "claude_work" }));
    expect(log.spec).toEqual({ provider: "claude", agent: "claude", model: null });
    expect(log.input?.env).toEqual({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/homes/work" });
    await runner.run(request({ providerInstanceId: "claudeAgent" }));
    expect(log.input?.env).toEqual({ PATH: "/bin" });
  });
});
