import { describe, expect, test } from "bun:test";
import type { LLMProvider, OpenSeekMessage, ProviderCapability } from "@openseek/provider";
import { createMockModel, textChunks, toolCallChunks } from "../../session/src/mock-provider.ts";
import { classifyError } from "../src/agent/errors.ts";
import { reportTask, resolveOsp } from "../src/agent/osp.ts";
import { deriveStatus, STALL_MS } from "../src/agent/status.ts";
import { AgentStore } from "../src/agent/store.ts";
import { runWorker, type WorkerDeps } from "../src/agent/worker.ts";
import { parseAgentFlags, reapOrphan } from "../src/agent-cli.ts";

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

/** Provider whose Nth doStream call follows phases[N]; `error` phases throw. */
function scriptedProvider(phases: Phase[], seenOpts: unknown[] = []): LLMProvider & { calls: () => number } {
  const ok = phases.map((p) => ("chunks" in p ? p : { chunks: [] }));
  const handle = createMockModel({ phases: ok });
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
    createClient: (_m: string, opts: unknown) => {
      seenOpts.push(opts);
      return model;
    },
    capability: () => CAP,
    calls: () => n,
  } as unknown as LLMProvider & { calls: () => number };
}

const submit = (status = "done", summary = "all good") =>
  toolCallChunks("submit_result", { status, summary }, "sr-1");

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

describe("agent worker", () => {
  test("submit_result completes the run with structured result", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "do it", name: "t1" });
    const status = await runWorker(run.id, deps(store, scriptedProvider([{ chunks: submit() }, { chunks: textChunks("ok") }])));
    expect(status).toBe("completed");
    const row = store.getRun(run.id);
    expect(row?.outcome).toBe("success");
    expect(JSON.parse(row?.result_json ?? "{}").summary).toBe("all good");
    expect(row?.turns).toBe(1);
    expect(store.events(run.id).map((e) => e.kind)).toContain("result");
  });

  test("retryable provider errors back off and recover, not fail", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const e503 = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    const provider = scriptedProvider([{ error: e503 }, { error: e503 }, { chunks: submit() }, { chunks: textChunks("ok") }]);
    const status = await runWorker(run.id, deps(store, provider));
    expect(status).toBe("completed");
    expect(store.events(run.id).filter((e) => e.kind === "retry").length).toBe(2);
  });

  test("the retrying flag clears on the first streamed output, not at turn end", async () => {
    // The Fleet breaker counts flags=retrying runs; a recovered run doing tool
    // calls must not still look like it is in backoff.
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const timeout = Object.assign(new Error("Request timed out"), { name: "TimeoutError" });
    const flagsSeen: string[] = [];
    const { z } = await import("zod");
    const read = { name: "read", description: "r", inputSchema: z.object({ path: z.string() }), permission: "auto", async call() { flagsSeen.push(store.getRun(run.id)?.flags ?? "?"); return { kind: "text", text: "x" }; } };
    const provider = scriptedProvider([{ error: timeout }, { chunks: toolCallChunks("read", { path: "a" }, "r-1") }, { chunks: submit() }, { chunks: textChunks("ok") }]);
    // biome-ignore lint/suspicious/noExplicitAny: test double for a Tool.
    const status = await runWorker(run.id, deps(store, provider, { tools: new Map([["read", read as any]]) }));
    expect(status).toBe("completed");
    expect(store.events(run.id).some((e) => e.kind === "retry")).toBe(true);
    expect(flagsSeen).toEqual([""]);
    expect(store.events(run.id).map((e) => e.kind)).toContain("retry-recovered");
  });

  test("non-retryable error fails the run with a classified reason", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const e401 = Object.assign(new Error("bad key"), { statusCode: 401 });
    expect(await runWorker(run.id, deps(store, scriptedProvider([{ error: e401 }])))).toBe("failed");
    expect(store.getRun(run.id)?.error).toStartWith("auth:");
  });

  test("no submit_result → one nudge, then completed with outcome unknown", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const provider = scriptedProvider([{ chunks: textChunks("first answer") }, { chunks: textChunks("still no tool") }]);
    expect(await runWorker(run.id, deps(store, provider))).toBe("completed");
    const row = store.getRun(run.id);
    expect(row?.outcome).toBe("unknown");
    expect(JSON.parse(row?.result_json ?? "{}").summary).toBe("still no tool");
    expect(store.events(run.id).some((e) => e.kind === "user")).toBe(true);
  });

  test("external abort cancels; osp sees running + cancelled and headers carry execution id", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const posts: Record<string, unknown>[] = [];
    const fakeFetch = (async (_u: string, init: RequestInit) => {
      posts.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const ctl = new AbortController();
    const seen: unknown[] = [];
    const provider = scriptedProvider([{ chunks: textChunks("a") }, { chunks: textChunks("b") }], seen);
    ctl.abort();
    const status = await runWorker(run.id, deps(store, provider, {
      osp: { url: "http://osp", client: "openseek" },
      fetchFn: fakeFetch,
      signal: ctl.signal,
    }));
    expect(status).toBe("cancelled");
    expect(posts.map((p) => p.status)).toEqual(["running", "cancelled"]);
    expect(posts[0]?.execution_id).toBe(`openseek:${run.id}`);
  });

  test("osp headers reach the provider client", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const seen: Array<{ extraHeaders?: Record<string, string> }> = [];
    const provider = scriptedProvider([{ chunks: submit() }, { chunks: textChunks("ok") }], seen);
    const fakeFetch = (async () => new Response("{}", { status: 202 })) as unknown as typeof fetch;
    await runWorker(run.id, deps(store, provider, { osp: { url: "http://osp", client: "c" }, fetchFn: fakeFetch }));
    expect(seen[0]?.extraHeaders?.["X-Osp-Execution-Id"]).toBe(`openseek:${run.id}`);
  });

  test("a pinned execution id replaces the default on model requests", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    const seen: Array<{ extraHeaders?: Record<string, string> }> = [];
    const provider = scriptedProvider([{ chunks: submit() }, { chunks: textChunks("ok") }], seen);
    const fakeFetch = (async () => new Response("{}", { status: 202 })) as unknown as typeof fetch;
    await runWorker(run.id, deps(store, provider, { osp: { url: "http://osp", client: "c", executionId: "ab:c1:a:t1" }, fetchFn: fakeFetch }));
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((o) => o.extraHeaders?.["X-Osp-Execution-Id"]))).toEqual(new Set(["ab:c1:a:t1"]));
  });

  test("path policy denies out-of-root tools inside a worker", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp/ws-root", prompt: "x" });
    const provider = scriptedProvider([
      { chunks: toolCallChunks("read", { path: "/etc/passwd" }, "c1") },
      { chunks: submit() },
      { chunks: textChunks("ok") },
    ]);
    // A stub read tool that would leak if the policy let it through.
    const { z } = await import("zod");
    let executed = 0;
    const read = { name: "read", description: "r", inputSchema: z.object({ path: z.string() }), permission: "auto", async call() { executed += 1; return { kind: "text", text: "x" }; } };
    // biome-ignore lint/suspicious/noExplicitAny: test stub tool.
    await runWorker(run.id, deps(store, provider, { tools: new Map([["read", read as any]]) }));
    expect(executed).toBe(0);
    expect(store.events(run.id).some((e) => e.kind === "policy-deny")).toBe(true);
  });

  test("command policy blocks git push in a worker; allowRules on the run lifts it; sub-agents get the policy", async () => {
    const { z } = await import("zod");
    const ran: string[] = [];
    const bash = { name: "bash", description: "b", inputSchema: z.object({ command: z.string() }), permission: "ask", async call(i: { command: string }) { ran.push(i.command); return { kind: "text", text: "ok" }; } };
    const script = () => scriptedProvider([
      { chunks: toolCallChunks("bash", { command: "git add -A && git push origin main" }, "c1") },
      { chunks: submit() },
      { chunks: textChunks("ok") },
    ]);
    const store = new AgentStore(":memory:");
    const blocked = store.createRun({ cwd: "/tmp/ws-root", prompt: "x" });
    let inherited: unknown = null;
    // biome-ignore lint/suspicious/noExplicitAny: test stub tool.
    await runWorker(blocked.id, deps(store, script(), { tools: new Map([["bash", bash as any]]), onPolicy: (p) => { inherited = p; } }));
    expect(ran).toEqual([]);
    const deny = store.events(blocked.id).find((e) => e.kind === "policy-deny");
    expect(JSON.parse(deny?.data_json ?? "{}").rule).toBe("git-push");
    expect(typeof inherited).toBe("function");

    const allowed = store.createRun({ cwd: "/tmp/ws-root", prompt: "x", policy: { allowRules: ["git-push"] } });
    // biome-ignore lint/suspicious/noExplicitAny: test stub tool.
    await runWorker(allowed.id, deps(store, script(), { tools: new Map([["bash", bash as any]]) }));
    expect(ran).toEqual(["git add -A && git push origin main"]);
  });
});

describe("status / errors / osp / flags", () => {
  test("stalled and orphaned are derived, not stored", () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" }, 1000);
    store.updateRun(run.id, { status: "running", pid: 4242, last_event_at: 1000 });
    const row = store.getRun(run.id);
    if (!row) throw new Error("missing");
    expect(deriveStatus(row, 1000 + STALL_MS + 1, () => true).flags).toContain("stalled");
    expect(deriveStatus({ ...row, active_tool: "bash" }, 1000 + STALL_MS + 1, () => true).flags).not.toContain("stalled");
    expect(deriveStatus(row, 2000, () => false).orphaned).toBe(true);
  });

  test("a queued run whose worker died is reaped as failed with a log pointer", () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x" });
    store.updateRun(run.id, { pid: 2 ** 22 + 12345 });
    const row = store.getRun(run.id);
    if (!row) throw new Error("missing");
    const reaped = reapOrphan(store, row, "/tmp/agent.sqlite");
    expect(reaped.status).toBe("failed");
    expect(reaped.error).toContain(`agent-logs/${run.id}.log`);
  });

  test("classifyError", () => {
    expect(classifyError(Object.assign(new Error("x"), { statusCode: 429 })).retryable).toBe(true);
    expect(classifyError(new Error("fetch failed: ECONNREFUSED")).kind).toBe("network");
    expect(classifyError(Object.assign(new Error("x"), { statusCode: 400 })).retryable).toBe(false);
  });

  test("resolveOsp prefers OSP_CLIENT, then baseURL tag", () => {
    expect(resolveOsp({})).toBeNull();
    expect(resolveOsp({ OSP_URL: "http://h:8002/" }, "http://h:8002/c/oc-mac/v1")).toEqual({ url: "http://h:8002", client: "oc-mac" });
    expect(resolveOsp({ OSP_URL: "http://h:8002", OSP_CLIENT: "fleet" })?.client).toBe("fleet");
  });

  test("reportTask swallows network errors", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await reportTask({ url: "http://x", client: "c" }, "r_1", "running", {}, boom)).toBe(false);
  });

  test("parseAgentFlags", () => {
    const f = parseAgentFlags(["fix", "the", "bug", "--cwd", "/a", "--read-root", "/r1", "--read-root", "/r2", "--wait"]);
    expect(f.positional).toEqual(["fix", "the", "bug"]);
    expect(f.values.get("read-root")).toEqual(["/r1", "/r2"]);
    expect(f.bools.has("wait")).toBe(true);
  });
});
