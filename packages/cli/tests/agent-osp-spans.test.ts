import { describe, expect, test } from "bun:test";
import type { ModelCallData } from "../src/agent/model-call.ts";
import { resolveOsp } from "../src/agent/osp.ts";
import { OspSpans } from "../src/agent/osp-spans.ts";

const TARGET = { url: "http://osp", client: "openseek" };

function harness(fail = false) {
  let t = 1000;
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    if (fail) throw new Error("proxy down");
    return new Response("{}", { status: 202 });
  }) as unknown as typeof fetch;
  const spans = new OspSpans(TARGET, "r_1", () => t, fetchFn);
  return { spans, posts, tick: (ms: number) => { t += ms; }, now: () => t };
}

const call = (over: Partial<ModelCallData> = {}): ModelCallData => ({
  id: "mc_1", purpose: "step", model: "org/qwen", startedAt: 1000, firstOutputAt: 1100, endedAt: 1500,
  status: "completed", inputTokens: 90, outputTokens: 9, reasoningTokens: null, cacheReadTokens: 40,
  cacheWriteTokens: null, proxyRequestId: "mc_1", ...over,
});

describe("OspSpans", () => {
  test("a model call reports durations, not clock times, and only known counters", async () => {
    const h = harness();
    h.tick(600);
    h.spans.modelCall(call());
    await h.spans.flush();
    expect(h.posts[0]?.url).toBe("http://osp/_osp/span");
    expect(h.posts[0]?.body).toEqual({
      execution_id: "openseek:r_1", client: "openseek", span_id: "r_1:mc_1", kind: "model", name: "model-call",
      status: "completed", duration_ms: 500, ended_ago_ms: 100, model: "org/qwen", ttft_ms: 100,
      input_tokens: 90, output_tokens: 9, cache_read_tokens: 40, correlation: "mc_1", depends_on: [],
    });
  });

  test("statuses, summaries and missing first output", async () => {
    const h = harness();
    h.spans.modelCall(call({ id: "a", status: "error", firstOutputAt: null, purpose: "summary", proxyRequestId: null }));
    h.spans.modelCall(call({ id: "b", status: "cancelled" }));
    await h.spans.flush();
    expect(h.posts[0]?.body).toMatchObject({ status: "failed", name: "compaction" });
    expect(h.posts[0]?.body).not.toHaveProperty("ttft_ms");
    expect(h.posts[0]?.body).not.toHaveProperty("correlation");
    expect(h.posts[1]?.body.status).toBe("cancelled");
  });

  test("order: tools follow their request, the next request follows those tools", async () => {
    const h = harness();
    h.spans.toolStart("t1", "read", "mc_1");
    h.spans.toolStart("t2", "bash", "mc_1");
    h.tick(30);
    h.spans.toolEnd("t1", false);
    h.spans.toolEnd("t2", true);
    h.spans.modelCall(call());
    h.spans.modelCall(call({ id: "mc_2" }));
    h.spans.modelCall(call({ id: "mc_3" }));
    await h.spans.flush();
    const by = Object.fromEntries(h.posts.map((p) => [p.body.span_id, p.body]));
    expect(by["r_1:t1"]).toMatchObject({ kind: "tool", name: "read", status: "completed", duration_ms: 30, depends_on: ["r_1:mc_1"] });
    expect(by["r_1:t2"]?.status).toBe("failed");
    expect(by["r_1:mc_1"]?.depends_on).toEqual([]);
    expect(by["r_1:mc_2"]?.depends_on).toEqual(["r_1:t1", "r_1:t2"]);
    expect(by["r_1:mc_3"]?.depends_on).toEqual(["r_1:mc_2"]);
  });

  test("a tool still open at the end is interrupted, and ids stay within the proxy's rules", async () => {
    const h = harness();
    h.spans.toolStart("bad id/1", "mcp tool!", "mc_1");
    await h.spans.flush();
    expect(h.posts[0]?.body).toMatchObject({ span_id: "r_1:bad-id-1", name: "mcp-tool-", status: "interrupted", incomplete: true });
  });

  test("a failing proxy never throws", async () => {
    const h = harness(true);
    h.spans.toolStart("t1", "read", "mc_1");
    h.spans.toolEnd("t1", false);
    h.spans.modelCall(call());
    await h.spans.flush();
    expect(h.posts.length).toBe(2);
  });

  test("no target sends nothing", async () => {
    const posts: unknown[] = [];
    const spans = new OspSpans(null, "r", () => 1, (async () => { posts.push(1); return new Response(); }) as unknown as typeof fetch);
    spans.toolStart("t", "read", "c");
    spans.toolEnd("t", false);
    spans.modelCall(call());
    await spans.flush();
    expect(posts).toEqual([]);
  });
});

describe("resolveOsp", () => {
  test("a proxy base URL turns reporting on, OSP_URL wins, off turns it off", () => {
    const base = "http://10.0.0.1:8002/c/openseek/v1";
    expect(resolveOsp({}, base)).toEqual({ url: "http://10.0.0.1:8002", client: "openseek" });
    expect(resolveOsp({ OSP_URL: "http://other/" }, base)).toEqual({ url: "http://other", client: "openseek" });
    expect(resolveOsp({ OSP_URL: "off" }, base)).toBeNull();
    expect(resolveOsp({}, "https://api.openai.com/v1")).toBeNull();
    expect(resolveOsp({}, "http://x/c/a/v1/extra")).toBeNull();
    expect(resolveOsp({})).toBeNull();
  });
});

describe("worker reports spans", () => {
  test("a run posts its model and tool spans before the terminal task report", async () => {
    const { AgentStore } = await import("../src/agent/store.ts");
    const { runWorker } = await import("../src/agent/worker.ts");
    const { createMockModel, textChunks, toolCallChunks } = await import("../../session/src/mock-provider.ts");
    const handle = createMockModel({
      phases: [
        { chunks: toolCallChunks("submit_result", { status: "done", summary: "ok" }, "sr-1") },
        { chunks: textChunks("ok") },
      ],
    });
    const provider = {
      id: "mock", protocol: "openai-compat", defaultModel: "m", createClient: () => handle.model,
      capability: () => ({ contextWindow: 8192, maxOutput: 1024, supportsThinking: false, supportsCacheControl: false, supportsToolUse: true, payloadMode: "chat-completions", requiresReasoningReplay: false }),
    };
    const paths: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    let spansDone = 0;
    let doneAtTerminal = -1;
    const fetchFn = (async (url: string, init: RequestInit) => {
      const path = String(url).replace("http://osp", "");
      paths.push(path);
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (path === "/_osp/task" && body.status !== "running") doneAtTerminal = spansDone;
      if (path === "/_osp/span") {
        await new Promise((r) => setTimeout(r, 20));
        spansDone += 1;
      }
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "CANARY-PROMPT" });
    const status = await runWorker(run.id, {
      store, provider: provider as never, model: "m", tools: new Map(), osp: TARGET, fetchFn,
      backoffMs: [0], sleep: async () => {},
      initialMessages: (r) => [{ role: "user", content: [{ type: "text", text: r.prompt }] }] as never,
    });
    expect(status).toBe("completed");
    expect(paths.at(-1)).toBe("/_osp/task");
    const spans = bodies.filter((_, i) => paths[i] === "/_osp/span");
    expect(spans.map((s) => s.kind).sort()).toEqual(["model", "tool"]);
    const model = spans.find((s) => s.kind === "model");
    const tool = spans.find((s) => s.kind === "tool");
    expect(tool?.depends_on).toEqual([model?.span_id]);
    expect(tool?.status).toBe("completed");
    expect(doneAtTerminal).toBe(2);
    expect(model?.correlation).toMatch(/^mc_/);
    expect(JSON.stringify(bodies)).not.toContain("CANARY");
  });
});
