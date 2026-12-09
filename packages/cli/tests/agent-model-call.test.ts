import { describe, expect, test } from "bun:test";
import type { LLMProvider, OpenSeekMessage, ProviderCapability } from "@openseek/provider";
import { z } from "zod";
import { createMockModel, textChunks, toolCallChunks } from "../../session/src/mock-provider.ts";
import { llmSummarizer } from "../src/agent/context.ts";
import { ModelCall, type ModelCallData } from "../src/agent/model-call.ts";
import { AgentStore } from "../src/agent/store.ts";
import { runWorker, type WorkerDeps } from "../src/agent/worker.ts";

const CAP: ProviderCapability = {
  contextWindow: 8192,
  maxOutput: 1024,
  supportsThinking: false,
  supportsCacheControl: false,
  supportsToolUse: true,
  payloadMode: "chat-completions",
  requiresReasoningReplay: false,
};

// biome-ignore lint/suspicious/noExplicitAny: mock chunk scripts are structurally typed.
type Phase = { chunks: any[] } | { error: Error };

function scripted(phases: Phase[], seen: Array<{ extraHeaders?: Record<string, string> }> = []): LLMProvider {
  const handle = createMockModel({ phases: phases.filter((p): p is { chunks: unknown[] } => "chunks" in p) });
  let n = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the mock model is a structural SDK object.
  const base = handle.model as any;
  const model = {
    ...base,
    // biome-ignore lint/suspicious/noExplicitAny: forwarding SDK call options.
    async doStream(o: any) {
      const p = phases[n];
      n += 1;
      if (p && "error" in p) throw p.error;
      return base.doStream(o);
    },
  };
  return {
    id: "mock",
    protocol: "openai-compat",
    defaultModel: "m",
    createClient: (_m: string, opts: { extraHeaders?: Record<string, string> }) => {
      seen.push(opts);
      return model;
    },
    capability: () => CAP,
  } as unknown as LLMProvider;
}

function deps(store: AgentStore, provider: LLMProvider, extra: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    store,
    provider,
    model: "m",
    tools: new Map(),
    osp: null,
    backoffMs: [0, 0, 0],
    sleep: async () => {},
    initialMessages: (r) => [{ role: "user", content: [{ type: "text", text: r.prompt }] } as OpenSeekMessage],
    ...extra,
  };
}

const submit = () => toolCallChunks("submit_result", { status: "done", summary: "ok" }, "sr-1");
const calls = (store: AgentStore, id: string) =>
  store.events(id).filter((e) => e.kind === "model-call").map((e) => JSON.parse(e.data_json) as ModelCallData);

function tracker(proxied = false) {
  let t = 100;
  const out: ModelCallData[] = [];
  const call = new ModelCall({ purpose: "step", model: "m", now: () => t, proxied, emit: (d) => out.push(d) });
  return { call, out, tick: (ms: number) => { t += ms; } };
}

describe("ModelCall", () => {
  test("times the request from start to last model output, ignoring later tool time", () => {
    const { call, out, tick } = tracker();
    tick(10);
    call.firstOutput();
    tick(5);
    call.observe({ type: "text-delta", delta: "x" });
    tick(5);
    call.observe({ type: "tool-call", call: { id: "c", name: "t", input: {} } });
    tick(1000); // the tool runs; the SDK holds finish until it is done
    call.observe({ type: "finish", usage: undefined });
    call.finish();
    expect(out[0]).toMatchObject({ startedAt: 100, firstOutputAt: 110, endedAt: 120, status: "completed" });
  });

  test("reads current and older usage shapes", () => {
    const a = tracker();
    // biome-ignore lint/suspicious/noExplicitAny: partial SDK usage objects.
    a.call.observe({ type: "finish", usage: { inputTokens: 90, outputTokens: 9, inputTokenDetails: { cacheReadTokens: 40, cacheWriteTokens: 2 }, outputTokenDetails: { reasoningTokens: 3 } } as any });
    a.call.finish();
    expect(a.out[0]).toMatchObject({ inputTokens: 90, outputTokens: 9, cacheReadTokens: 40, cacheWriteTokens: 2, reasoningTokens: 3 });
    const b = tracker();
    // biome-ignore lint/suspicious/noExplicitAny: partial SDK usage objects.
    b.call.observe({ type: "turn-end", usage: { inputTokens: 7, outputTokens: 1, cachedInputTokens: 5, cacheCreationInputTokens: 1, reasoningTokens: 2 } as any });
    b.call.finish();
    expect(b.out[0]).toMatchObject({ inputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 2 });
  });

  test("unreported counters stay null, a reported zero stays zero", () => {
    const a = tracker();
    a.call.finish();
    expect(a.out[0]).toMatchObject({ inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null });
    const b = tracker();
    // biome-ignore lint/suspicious/noExplicitAny: partial SDK usage objects.
    b.call.observe({ type: "finish", usage: { inputTokens: 0, outputTokens: Number.NaN } as any });
    b.call.finish();
    expect(b.out[0]).toMatchObject({ inputTokens: 0, outputTokens: null });
  });

  test("status: error with kind, cancelled wins, finish emits once", () => {
    const a = tracker();
    const err = Object.assign(new Error("secret upstream text"), { statusCode: 503 });
    a.call.observe({ type: "error", err });
    a.call.finish(err);
    a.call.finish(err);
    expect(a.out.length).toBe(1);
    expect(a.out[0]).toMatchObject({ status: "error", errorKind: "provider", firstOutputAt: null });
    expect(JSON.stringify(a.out[0])).not.toContain("secret upstream text");
    const b = tracker();
    b.call.finish(err, true);
    expect(b.out[0]?.status).toBe("cancelled");
    expect(b.out[0]).not.toHaveProperty("errorKind");
  });

  test("the request id is only for an osp proxy", () => {
    const off = tracker(false);
    expect(off.call.headers).toEqual({});
    off.call.finish();
    expect(off.out[0]?.proxyRequestId).toBeNull();
    const on = tracker(true);
    expect(on.call.headers).toEqual({ "X-Osp-Request-Id": on.call.id });
    on.call.finish();
    expect(on.out[0]?.proxyRequestId).toBe(on.call.id);
  });
});

describe("worker model-call events", () => {
  test("one per request, ending before the tool it called finishes", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const slow = {
      name: "slow",
      description: "s",
      inputSchema: z.object({}),
      permission: "auto",
      async call() {
        await new Promise((r) => setTimeout(r, 60));
        return { kind: "text", text: "done" };
      },
    };
    const provider = scripted([{ chunks: toolCallChunks("slow", {}, "c1") }, { chunks: submit() }, { chunks: textChunks("ok") }]);
    // biome-ignore lint/suspicious/noExplicitAny: test stub tool.
    expect(await runWorker(run.id, deps(store, provider, { tools: new Map([["slow", slow as any]]) }))).toBe("completed");
    const cs = calls(store, run.id);
    expect(cs.length).toBe(2);
    const first = cs[0] as ModelCallData;
    const toolEnd = store.events(run.id).find((e) => e.kind === "tool-result")?.ts ?? 0;
    expect(first.purpose).toBe("step");
    expect(first.startedAt).toBeLessThanOrEqual(first.firstOutputAt ?? -1);
    expect(first.firstOutputAt ?? Infinity).toBeLessThanOrEqual(first.endedAt);
    expect(toolEnd - first.endedAt).toBeGreaterThanOrEqual(50);
    expect((cs[1] as ModelCallData).startedAt).toBeGreaterThanOrEqual(toolEnd);
  });

  test("failed requests are recorded and each retry is a new call", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const e503 = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    const provider = scripted([{ error: e503 }, { chunks: submit() }]);
    await runWorker(run.id, deps(store, provider));
    const cs = calls(store, run.id);
    expect(cs.map((c) => c.status)).toEqual(["error", "completed"]);
    expect(cs[0]?.errorKind).toBe("provider");
    expect(cs[0]?.inputTokens).toBeNull();
    expect(cs[0]?.id).not.toBe(cs[1]?.id);
  });

  test("an aborted run records its call as cancelled", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const ctl = new AbortController();
    const provider = scripted([{ chunks: textChunks("a") }]);
    const original = provider.createClient.bind(provider);
    provider.createClient = ((...a: Parameters<typeof original>) => {
      ctl.abort();
      return original(...a);
    }) as typeof provider.createClient;
    expect(await runWorker(run.id, deps(store, provider, { signal: ctl.signal }))).toBe("cancelled");
    expect(calls(store, run.id).map((c) => c.status)).toEqual(["cancelled"]);
  });

  test("a provider failure after the abort still counts as cancelled", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const ctl = new AbortController();
    const provider = scripted([]);
    provider.createClient = (() => {
      ctl.abort();
      throw Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    }) as typeof provider.createClient;
    expect(await runWorker(run.id, deps(store, provider, { signal: ctl.signal }))).toBe("cancelled");
    expect(calls(store, run.id).map((c) => c.status)).toEqual(["cancelled"]);
  });

  test("a compaction summary is recorded as purpose=summary", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const long = "word ".repeat(400);
    const history = Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: long }],
    })) as OpenSeekMessage[];
    const provider = scripted([{ chunks: textChunks("the summary") }, { chunks: submit() }]);
    await runWorker(run.id, deps(store, provider, { contextWindow: 4000, initialMessages: () => history }));
    expect(calls(store, run.id).map((c) => c.purpose)).toEqual(["summary", "step"]);
  });

  test("each request sends its own id, matching its event", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const seen: Array<{ extraHeaders?: Record<string, string> }> = [];
    const provider = scripted([{ chunks: textChunks("a") }, { chunks: submit() }], seen);
    const fetchFn = (async () => new Response("{}", { status: 202 })) as unknown as typeof fetch;
    await runWorker(run.id, deps(store, provider, { osp: { url: "http://osp", client: "c" }, fetchFn }));
    const cs = calls(store, run.id);
    expect(cs.length).toBe(2);
    expect(seen.map((o) => o.extraHeaders?.["X-Osp-Request-Id"])).toEqual(cs.map((c) => c.id));
    expect(seen.every((o) => o.extraHeaders?.["X-Osp-Execution-Id"] === `openseek:${run.id}`)).toBe(true);
    expect(new Set(cs.map((c) => c.id)).size).toBe(2);
  });

  test("no osp means no request id header", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const seen: Array<{ extraHeaders?: Record<string, string> }> = [];
    await runWorker(run.id, deps(store, scripted([{ chunks: submit() }], seen)));
    expect(seen[0]?.extraHeaders).toBeUndefined();
    expect(calls(store, run.id)[0]?.proxyRequestId).toBeNull();
  });

  test("prompt and model text never reach the event", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "CANARY-PROMPT" });
    await runWorker(run.id, deps(store, scripted([{ chunks: textChunks("CANARY-OUTPUT") }, { chunks: submit() }])));
    const raw = store.events(run.id).filter((e) => e.kind === "model-call").map((e) => e.data_json).join("\n");
    expect(raw.length).toBeGreaterThan(0);
    expect(raw).not.toContain("CANARY");
  });
});

describe("summary requests", () => {
  test("record purpose=summary and send their own id", async () => {
    const out: ModelCallData[] = [];
    const seen: Array<{ extraHeaders?: Record<string, string> }> = [];
    const provider = scripted([{ chunks: textChunks("the summary") }], seen);
    const call = new ModelCall({ purpose: "summary", model: "m", now: Date.now, proxied: true, emit: (d) => out.push(d) });
    const summarize = llmSummarizer({
      provider,
      model: "m",
      capability: CAP,
      window: 8192,
      signal: new AbortController().signal,
      extraHeaders: { "X-Osp-Execution-Id": "openseek:r" },
      startCall: () => call,
      onRequest: () => {},
      onFirstOutput: () => {},
      onDone: () => {},
      onUsage: () => {},
    });
    expect(await summarize([{ role: "user", content: [{ type: "text", text: "x" }] }])).toBe("the summary");
    expect(out.length).toBe(1);
    expect(out[0]).toMatchObject({ purpose: "summary", status: "completed", proxyRequestId: call.id });
    expect(seen[0]?.extraHeaders).toEqual({ "X-Osp-Execution-Id": "openseek:r", "X-Osp-Request-Id": call.id });
  });
});
