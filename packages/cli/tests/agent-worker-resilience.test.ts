import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenSeekMessage } from "@openseek/provider";
import { textChunks, toolCallChunks } from "../../session/src/mock-provider.ts";
import { completedToolSteps } from "../../session/src/synthesize-turn.ts";
import { convertToAiSdk, replayableArgs } from "../../session/src/transform.ts";
import { CLEAR_TARGET, CLEAR_TRIGGER, CLEARED_PREFIX, clearToolResults, ContextManager, MAX_OVERFLOW_RECOVERIES, renderForSummary, resolveContextWindow, splitForSummary } from "../src/agent/context.ts";
import { AgentStore } from "../src/agent/store.ts";
import { abandonAfterAbort, runWorker } from "../src/agent/worker.ts";
import { realClock, type WorkerClock } from "../src/agent/deadline.ts";
import { killWorker } from "../src/agent-cli.ts";
import { CAP, type Phase, scriptedProvider, stubTool, submit, workerDeps, writeTool } from "./worker-harness.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "worker-resilience-"));
const e503 = () => Object.assign(new Error("Service Unavailable"), { statusCode: 503 });

/** Same chunks with a provider-shaped per-request usage on the finish part. */
function withUsage(chunks: ReturnType<typeof textChunks>, input: number, output = 1) {
  return chunks.map((c: { type: string }) =>
    c.type === "finish" ? { ...c, usage: { inputTokens: { total: input }, outputTokens: { total: output } } } : c,
  );
}

const user = (text: string): OpenSeekMessage => ({ role: "user", content: [{ type: "text", text }] });
const sys = (text: string): OpenSeekMessage => ({ role: "system", content: [{ type: "text", text }] });
const call = (id: string, pad = ""): OpenSeekMessage => ({ role: "assistant", content: [{ type: "tool_call", toolCallId: id, toolName: "write", args: { pad } }] });
const result = (id: string, text = "ok"): OpenSeekMessage => ({ role: "tool", toolCallId: id, content: [{ type: "tool_result", toolCallId: id, result: text }] });

describe("R-1: retry keeps completed tool calls", () => {
  test("a retryable error on step 3 keeps the 2 completed write calls in the retried request", async () => {
    const cwd = tmp();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd, prompt: "write two files" });
    const provider = scriptedProvider([
      { chunks: toolCallChunks("write", { path: "a.txt", content: "A" }, "w-1") },
      { chunks: toolCallChunks("write", { path: "b.txt", content: "B" }, "w-2") },
      { error: e503() },
      { chunks: submit() },
    ]);
    const status = await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["write", writeTool(cwd)]]) }));
    expect(status).toBe("completed");
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
    expect(existsSync(join(cwd, "b.txt"))).toBe(true);
    expect(store.events(run.id).filter((e) => e.kind === "retry").length).toBe(1);
    // prompts[3] is the first request after the retry.
    const retried = JSON.stringify(provider.prompts[3]);
    for (const id of ["w-1", "w-2"]) expect(retried).toContain(id);
    expect(retried).toContain("wrote a.txt");
    expect(retried).toContain("wrote b.txt");
  });

  test("the transcript stored while backing off already has the completed calls", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    let stored = "";
    const provider = scriptedProvider([{ chunks: toolCallChunks("read", {}, "r-1") }, { error: e503() }, { chunks: submit() }]);
    await runWorker(run.id, workerDeps(store, provider, {
      tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "contents" }))]]),
      sleep: async () => {
        stored = store.getRun(run.id)?.messages_json ?? "";
      },
    }));
    expect(stored).toContain("r-1");
  });

  test("a stream that errors right after a tool call keeps that call and its result", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const toolCall = toolCallChunks("read", {}, "r-1").filter((c: { type: string }) => c.type !== "finish");
    const provider = scriptedProvider([{ chunks: [...toolCall, { type: "error", error: e503() }] }, { chunks: submit() }]);
    const status = await runWorker(run.id, workerDeps(store, provider, {
      tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "contents" }))]]),
    }));
    expect(status).toBe("completed");
    const retried = JSON.stringify(provider.prompts[1]);
    expect(retried).toContain("r-1");
    expect(retried).toContain("contents");
  });

  test("an errored turn keeps only what ends on a finished tool result", () => {
    const tailText: OpenSeekMessage = { role: "assistant", content: [{ type: "text", text: "half an answ" }] };
    expect(completedToolSteps([call("a"), result("a"), tailText])).toEqual([call("a"), result("a")]);
    expect(completedToolSteps([tailText])).toEqual([]);
  });

  test("retries reset after a completed step: separate blips do not add up to a failure", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const step = (id: string): Phase => ({ chunks: toolCallChunks("read", {}, id) });
    const provider = scriptedProvider([{ error: e503() }, step("a"), { error: e503() }, step("b"), { error: e503() }, step("c"), { error: e503() }, { chunks: submit() }]);
    const status = await runWorker(run.id, workerDeps(store, provider, {
      backoffMs: [0],
      tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "x" }))]]),
    }));
    expect(status).toBe("completed");
  });
});

describe("worker step loop keeps the turn semantics", () => {
  test("submit_result ends the run without another model request", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const provider = scriptedProvider([{ chunks: submit() }, { chunks: textChunks("should not be requested") }]);
    expect(await runWorker(run.id, workerDeps(store, provider))).toBe("completed");
    expect(provider.calls()).toBe(1);
    expect(store.getRun(run.id)?.turns).toBe(1);
  });

  test("max_steps limits a turn: exhausted → nudge → one more budget → submit", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", maxSteps: 2 });
    const step = (id: string): Phase => ({ chunks: toolCallChunks("read", {}, id) });
    const provider = scriptedProvider([step("a"), step("b"), step("c"), { chunks: submit() }]);
    const status = await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "x" }))]]) }));
    expect(status).toBe("completed");
    expect(store.getRun(run.id)?.turns).toBe(2);
    expect(store.events(run.id).filter((e) => e.kind === "user").length).toBe(1);
    expect(JSON.stringify(provider.prompts[2])).toContain("have not called submit_result");
  });
});

describe("R-7: tool-call arguments that did not parse", () => {
  test("always replayed as a JSON object", () => {
    expect(replayableArgs({ a: 1 })).toEqual({ a: 1 });
    expect(replayableArgs('{"a":1}')).toEqual({ a: 1 });
    expect(replayableArgs('{"command": "ls')).toEqual({ _invalid_arguments: '{"command": "ls' });
    expect(replayableArgs("[1]")).toEqual({ _invalid_arguments: "[1]" });
    expect(replayableArgs(null)).toEqual({ _invalid_arguments: null });
  });

  test("the history a worker sends carries an object, and the tool's error stays", () => {
    const history: OpenSeekMessage[] = [
      { role: "user", content: [{ type: "text", text: "x" }] },
      { role: "assistant", content: [{ type: "tool_call", toolCallId: "c", toolName: "bash", args: '{"command": "ls' as never }] },
      { role: "tool", toolCallId: "c", content: [{ type: "tool_result", toolCallId: "c", result: { kind: "error", message: "Invalid input for tool bash" }, isError: true }] } as OpenSeekMessage,
    ];
    const text = JSON.stringify(convertToAiSdk(history));
    expect(text).toContain('"input":{"_invalid_arguments"');
    expect(text).toContain("Invalid input for tool bash");
  });
});

describe("R-2: worker context compaction", () => {
  test("R-5: with room in the window, no tool result is cleared", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const steps: Phase[] = Array.from({ length: 8 }, (_, i) => ({ chunks: toolCallChunks("read", { n: i }, `r-${i}`) }));
    const provider = scriptedProvider([...steps, { chunks: submit() }]);
    let n = 0;
    await runWorker(run.id, workerDeps(store, provider, {
      tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: `body-${n++}` }))]]),
    }));
    const last = JSON.stringify(provider.prompts.at(-1));
    for (let i = 0; i < 8; i++) expect(last).toContain(`body-${i}`);
    expect(store.events(run.id).filter((e) => e.kind === "compact")).toEqual([]);
  });

  test("R-5: past half the window the oldest results go in one batch; the markers say what to re-run", async () => {
    const big = "x".repeat(1500);
    const msgs: OpenSeekMessage[] = [{ role: "user", content: [{ type: "text", text: "task" }] }];
    for (let i = 0; i < 40; i++) {
      const name = i % 2 ? "read" : "bash";
      msgs.push({ role: "assistant", content: [{ type: "tool_call", toolCallId: `c${i}`, toolName: name, args: { path: `f${i}.js` } }] });
      msgs.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "tool_result", toolCallId: `c${i}`, result: `${big}-${i}`, isError: false }] } as OpenSeekMessage);
    }
    const ctx = new ContextManager(30000, async () => "unused");
    expect(ctx.estimate(msgs)).toBeGreaterThan(30000 * CLEAR_TRIGGER);
    const first = await ctx.prepare(msgs);
    expect(first.cleared?.results).toBeGreaterThan(0);
    expect(first.cleared?.afterTokens).toBeLessThanOrEqual(30000 * CLEAR_TARGET);
    expect(first.compaction).toBeUndefined();
    const text = JSON.stringify(first.messages);
    for (const i of [35, 36, 37, 38, 39]) expect(text).toContain(`${big}-${i}"`); // the last 5 stay
    expect(text).toContain(`${CLEARED_PREFIX} read`);
    expect(text).toContain("f1.js");
    expect(text).toContain("Run it again");
    // Re-readable results go first: a recent read is gone while an older shell output stays.
    expect(text).not.toContain(`${big}-33"`);
    expect(text).toContain(`${big}-30"`);

    // Small growth after a batch clears nothing: the prefix stays as it was for the server's cache.
    const grown: OpenSeekMessage[] = [...first.messages, { role: "user", content: [{ type: "text", text: "more" }] }];
    const second = await ctx.prepare(grown);
    expect(second.cleared).toBeUndefined();
    expect(second.messages).toBe(grown);
  });

  test("R-5: between the target and the trigger nothing is cleared", async () => {
    const msgs: OpenSeekMessage[] = [{ role: "user", content: [{ type: "text", text: "task" }] }];
    for (let i = 0; i < 20; i++) {
      msgs.push({ role: "assistant", content: [{ type: "tool_call", toolCallId: `c${i}`, toolName: "read", args: { path: "f" } }] });
      msgs.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "tool_result", toolCallId: `c${i}`, result: "y".repeat(1500), isError: false }] } as OpenSeekMessage);
    }
    const ctx = new ContextManager(1, async () => "unused");
    const window = Math.ceil(ctx.estimate(msgs) / ((CLEAR_TARGET + CLEAR_TRIGGER) / 2));
    const r = await new ContextManager(window, async () => "unused").prepare(msgs);
    expect(r.cleared).toBeUndefined();
    expect(r.messages).toBe(msgs);
  });

  test("R-5: a result smaller than its marker is left alone", () => {
    const msgs: OpenSeekMessage[] = [];
    for (let i = 0; i < 8; i++) {
      msgs.push({ role: "assistant", content: [{ type: "tool_call", toolCallId: `c${i}`, toolName: "read", args: { path: "f" } }] });
      msgs.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "tool_result", toolCallId: `c${i}`, result: "ok", isError: false }] } as OpenSeekMessage);
    }
    expect(clearToolResults(msgs, 10_000).cleared).toBe(0);
  });

  test("a long session on a small window never exceeds it and keeps the task", async () => {
    const store = new AgentStore(":memory:");
    const task = "TASK-MARKER: write forty files";
    const run = store.createRun({ cwd: tmp(), prompt: task });
    const stepsWanted = 40;
    let done = 0;
    const provider = scriptedProvider((prompt) => {
      const sent = JSON.stringify(prompt);
      if (sent.length / 3 > CAP.contextWindow) {
        return { error: Object.assign(new Error("This model's maximum context length is exceeded"), { statusCode: 400 }) };
      }
      if (sent.includes("You compress the work log")) return { chunks: textChunks("SUMMARY-MARKER of the earlier work") };
      if (done >= stepsWanted) return { chunks: submit() };
      done += 1;
      // tool_call args are not touched by microCompact: only a summary can shrink these.
      return { chunks: toolCallChunks("write", { path: `f${done}.txt`, content: "x".repeat(2000) }, `w-${done}`) };
    });
    const status = await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["write", writeTool(tmp())]]) }));
    expect(store.getRun(run.id)?.error).toBeNull();
    expect(status).toBe("completed");
    expect(done).toBe(stepsWanted);

    const compacts = store.events(run.id).filter((e) => e.kind === "compact").map((e) => JSON.parse(e.data_json));
    expect(compacts.length).toBeGreaterThan(0);
    expect(compacts[0].summary).toBe("llm");
    expect(compacts[0].afterTokens).toBeLessThan(CAP.contextWindow * 0.7);

    // biome-ignore lint/suspicious/noExplicitAny: SDK prompt shape.
    const workerPrompts = (provider.prompts as any[][]).filter((p) => !JSON.stringify(p).includes("You compress the work log"));
    const last = workerPrompts.at(-1) ?? [];
    expect(JSON.stringify(last)).toContain(task);
    expect(JSON.stringify(last)).toContain("SUMMARY-MARKER");
    // Every prompt stays well-formed: no tool result without its call.
    for (const prompt of workerPrompts) {
      const calls = new Set<string>();
      for (const m of prompt) {
        for (const part of Array.isArray(m.content) ? m.content : []) {
          if (part.type === "tool-call") calls.add(part.toolCallId);
          if (part.type === "tool-result") expect(calls.has(part.toolCallId)).toBe(true);
        }
      }
    }
  });

  test("provider-reported prompt tokens drive the trigger, not just characters", async () => {
    const msgs = [user("task"), call("a", "p".repeat(200)), result("a"), call("b", "p".repeat(200)), result("b"), call("c"), result("c")];
    const cm = new ContextManager(1000, async () => "SUM");
    expect((await cm.prepare(msgs)).compaction).toBeUndefined();
    cm.observe(800, msgs);
    const out = await cm.prepare(msgs);
    expect(out.compaction?.summary).toBe("llm");
    expect(out.compaction?.beforeTokens).toBeGreaterThanOrEqual(800);
    expect(JSON.stringify(out.messages)).toContain("SUM");
  });

  test("a run compacts on the prompt tokens its provider reports", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    let steps = 0;
    // Characters alone stay far below the trigger: only usage can fire it.
    const provider = scriptedProvider((prompt) => {
      if (JSON.stringify(prompt).includes("You compress the work log")) return { chunks: textChunks("SUMMARY-MARKER") };
      steps += 1;
      if (steps > 8) return { chunks: submit() };
      return { chunks: withUsage(toolCallChunks("read", { pad: "p".repeat(1500) }, `r-${steps}`), 7000) };
    });
    const status = await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "x" }))]]) }));
    expect(status).toBe("completed");
    expect(store.events(run.id).some((e) => e.kind === "compact")).toBe(true);
  });

  test("a failed summary skips this step while there is room, and falls back to a digest when there is not", async () => {
    const pad = "p".repeat(300);
    const msgs = [user("task"), call("a", pad), result("a"), call("b", pad), result("b"), call("c", pad), result("c")];
    const cm = new ContextManager(1000, async () => {
      throw new Error("server down");
    });
    cm.observe(750, msgs);
    const roomy = await cm.prepare(msgs);
    expect(roomy.compaction).toBeUndefined();
    expect(roomy.compactError).toContain("server down");
    expect(roomy.messages.length).toBe(msgs.length);
    cm.observe(950, msgs);
    const tight = await cm.prepare(msgs);
    expect(tight.compaction?.summary).toBe("digest");
    expect(JSON.stringify(tight.messages)).toContain("Session digest");
  });

  test("a summary that cannot get below the trigger does not repeat every step", async () => {
    const big = "y".repeat(9000); // the tail alone is over the trigger
    const msgs = [user("task"), call("a"), result("a"), call("b"), result("b"), call("c", big), result("c")];
    let summaries = 0;
    const cm = new ContextManager(1000, async () => {
      summaries += 1;
      return "SUM";
    });
    const first = await cm.prepare(msgs);
    expect(first.compaction).toBeDefined();
    const second = await cm.prepare(first.messages);
    expect(second.compaction).toBeUndefined();
    expect(summaries).toBe(1);
  });

  test("splitForSummary pins system, first and latest user; the tail never opens on a tool message", () => {
    const first = user("first task");
    const latest = user("current stage task");
    const msgs = [sys("s"), first, call("a"), result("a"), latest, call("b", "p".repeat(50)), result("b"), call("c", "p".repeat(50)), result("c")];
    const split = splitForSummary(msgs, 60);
    if (!split) throw new Error("expected a split");
    expect(split.head).toEqual([msgs[0] as OpenSeekMessage, first]);
    expect(split.lastUser).toBe(latest);
    expect(split.tail[0]?.role).toBe("assistant");
    expect(split.middle).not.toContain(first);
    expect(split.middle).not.toContain(latest);
    expect(split.middle.some((m) => m.role === "tool")).toBe(true);
    expect(splitForSummary([user("only"), call("a"), result("a")], 10)).toBeNull();
  });

  test("the summary request is bounded regardless of history size", () => {
    const msgs = Array.from({ length: 200 }, (_, i) => call(`c${i}`, "z".repeat(5000)));
    expect(renderForSummary(msgs, 1000).length).toBeLessThan(1100);
  });

  test("the context window comes from the server for self-hosted providers", async () => {
    const probe = async () => ({ ok: true, models: [{ id: "q", contextWindow: 262_144 }] });
    expect(await resolveContextWindow("vllm", "q", "http://h/v1", CAP, { probe })).toBe(262_144);
    expect(await resolveContextWindow("vllm", "other", "http://h/v1", CAP, { probe })).toBe(CAP.contextWindow);
    expect(await resolveContextWindow("openai", "q", "http://h/v1", CAP, { probe })).toBe(CAP.contextWindow);
    const down = async () => {
      throw new Error("refused");
    };
    expect(await resolveContextWindow("vllm", "q", "http://h/v1", CAP, { probe: down })).toBe(CAP.contextWindow);
  });
});

describe("R-3: last_prompt_tokens", () => {
  test("holds the latest request's prompt tokens, not a sum over the turn", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    expect(store.getRun(run.id)?.last_prompt_tokens).toBeNull();
    const seen: Array<number | null | undefined> = [];
    const provider = scriptedProvider([
      { chunks: withUsage(toolCallChunks("read", {}, "a"), 100) },
      { chunks: withUsage(toolCallChunks("read", {}, "b"), 150), before: () => void seen.push(store.getRun(run.id)?.last_prompt_tokens) },
      { chunks: withUsage(submit(), 170) },
    ]);
    await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "x" }))]]) }));
    const row = store.getRun(run.id);
    expect(seen).toEqual([100]); // written after each request, not only at the end
    expect(row?.last_prompt_tokens).toBe(170);
    expect(row?.tokens_in).toBe(420);
  });

  test("a carried run keeps the previous value until a new request reports usage", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    store.updateRun(run.id, { last_prompt_tokens: 999 });
    await runWorker(run.id, workerDeps(store, scriptedProvider([{ chunks: submit() }])));
    expect(store.getRun(run.id)?.last_prompt_tokens).toBe(999);
  });
});

describe("P9: context overflow", () => {
  const overflow = () => new Error("This model's maximum context length is 8192 tokens. However, your prompt contains at least 8193 input tokens.");
  const reader = (text: string) => new Map([["read", stubTool("read", () => ({ kind: "text", text }))]]);

  test("a request rejected as too long clears the newest oversized result and the run continues", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const big = "G".repeat(5000);
    const provider = scriptedProvider([{ chunks: toolCallChunks("read", { path: "shot.png" }, "r-1") }, { error: overflow() }, { chunks: submit() }]);
    const status = await runWorker(run.id, workerDeps(store, provider, { tools: reader(big) }));
    expect(status).toBe("completed");
    expect(JSON.stringify(provider.prompts[1])).toContain("GGGG");
    const retried = JSON.stringify(provider.prompts[2]);
    expect(retried).not.toContain("GGGG");
    expect(retried).toContain("shot.png");
    expect(store.events(run.id).filter((e) => e.kind === "compact").map((e) => JSON.parse(e.data_json).strategy)).toEqual(["overflow"]);
    expect(store.events(run.id).some((e) => e.kind === "retry")).toBe(false);
  });

  test("the first try leaves smaller results; a second overflow clears them too", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const tool = stubTool("read", (i) => ({ kind: "text", text: (i as { path: string }).path === "big" ? "G".repeat(5000) : "M".repeat(400) }));
    const provider = scriptedProvider([
      { chunks: toolCallChunks("read", { path: "small" }, "r-1") },
      { chunks: toolCallChunks("read", { path: "big" }, "r-2") },
      { error: overflow() },
      { error: overflow() },
      { chunks: submit() },
    ]);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["read", tool]]) }))).toBe("completed");
    expect(JSON.stringify(provider.prompts[3])).not.toContain("GGGG");
    expect(JSON.stringify(provider.prompts[3])).toContain("MMMM");
    expect(JSON.stringify(provider.prompts[4])).not.toContain("MMMM");
  });

  test("an overflow with no tool result to clear fails with the server's message", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const provider = scriptedProvider(() => ({ error: overflow() }));
    expect(await runWorker(run.id, workerDeps(store, provider))).toBe("failed");
    expect(store.getRun(run.id)?.error).toContain("maximum context length");
    expect(provider.calls()).toBeLessThanOrEqual(MAX_OVERFLOW_RECOVERIES + 1);
  });

  test("recovery is bounded when every request overflows", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const provider = scriptedProvider((_p, n) => (n === 0 ? { chunks: toolCallChunks("read", {}, "r-1") } : { error: overflow() }));
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: reader("R".repeat(500)) }))).toBe("failed");
    expect(provider.calls()).toBeLessThanOrEqual(MAX_OVERFLOW_RECOVERIES + 2);
  });

  test("a worker's edit stays out of the next request", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const edit = stubTool("edit", () => ({ kind: "diff", before: "FILE-BODY-BEFORE", after: "FILE-BODY-AFTER", path: "a.ts" }));
    const provider = scriptedProvider([{ chunks: toolCallChunks("edit", {}, "e-1") }, { chunks: submit() }]);
    await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["edit", edit]]) }));
    const sent = JSON.stringify(provider.prompts[1]);
    expect(sent).toContain("a.ts");
    expect(sent).not.toContain("FILE-BODY");
    expect(store.getRun(run.id)?.messages_json).not.toContain("FILE-BODY");
  });
});

describe("P10: a tool that never returns", () => {
  const fast: WorkerClock = {
    now: () => Date.now(),
    setTimer(fn, ms) {
      const t = setTimeout(fn, Math.min(ms, 30));
      return () => clearTimeout(t);
    },
  };
  const hung = () => new Map([["bash", stubTool("bash", () => new Promise(() => {}))]]);

  test("cancel ends the run and records which tool was abandoned", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const ctl = new AbortController();
    const provider = scriptedProvider([{ chunks: toolCallChunks("bash", { command: "x" }, "b-1") }]);
    setTimeout(() => ctl.abort(), 60);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: hung(), clock: fast, signal: ctl.signal }))).toBe("cancelled");
    expect(store.getRun(run.id)?.active_tool).toBeNull();
    const abandoned = store.events(run.id).find((e) => e.kind === "tool-abandoned");
    expect(JSON.parse(abandoned?.data_json ?? "{}").tool).toBe("bash");
  });

  test("the run budget ends it as a timeout that names the tool", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 100 });
    const provider = scriptedProvider([{ chunks: toolCallChunks("bash", { command: "x" }, "b-1") }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: hung(), clock: fast }))).toBe("failed");
    expect(store.getRun(run.id)?.error).toContain("tool bash still running");
  });

  test("a step that finishes within the grace period is not abandoned", async () => {
    const ctl = new AbortController();
    const seen: number[] = [];
    let abandoned = false;
    async function* src() {
      yield 1;
      await Bun.sleep(5);
      yield 2;
    }
    for await (const v of abandonAfterAbort(src(), ctl.signal, 1000, realClock, () => {
      abandoned = true;
    })) {
      seen.push(v);
      ctl.abort();
    }
    expect(seen).toEqual([1, 2]);
    expect(abandoned).toBe(false);
  });
});

describe("P10: killWorker", () => {
  test("a worker that ignores signals is killed and the run gets the given end state", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const child = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; while :; do sleep 1; done"], { stdout: "ignore", stderr: "ignore" });
    store.updateRun(run.id, { status: "running", pid: child.pid, active_tool: "bash" });
    const row = store.getRun(run.id);
    if (!row) throw new Error("no run");
    const ended = killWorker(store, row, "cancelled", "worker killed");
    expect(await child.exited).not.toBe(0);
    expect(ended.status).toBe("cancelled");
    expect(ended.error).toBe("worker killed");
    expect(ended.active_tool).toBeNull();
  });
});
