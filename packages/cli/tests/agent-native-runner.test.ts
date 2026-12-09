import { describe, expect, test } from "bun:test";
import { runNative } from "../src/agent/native/runner.ts";
import type { NativeSpec } from "../src/agent/native/types.ts";
import { AgentStore } from "../src/agent/store.ts";
import { block, FakeAdapter, type ScriptTurn } from "./agent-native-fakes.ts";

const finding = {
  where: "a.ts:1",
  severity: "wrong",
  quote: "q",
  problem: "p",
  evidence: "e",
  suggested_fix: "s",
};

function setup(
  opts: {
    provider?: string;
    model?: string;
    policy?: object;
    timeoutMs?: number;
    cwd?: string;
  } = {},
) {
  const store = new AgentStore(":memory:");
  const run = store.createRun({
    cwd: opts.cwd ?? "/tmp/native-cwd",
    prompt: "Do the task.",
    name: "job",
    provider: opts.provider ?? "claude",
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  return { store, id: run.id };
}

function adapterFor(turns: ScriptTurn[]) {
  let made: FakeAdapter | null = null;
  const factory = (spec: NativeSpec) => {
    made = new FakeAdapter(spec, turns);
    return made;
  };
  return { factory, get: () => made as unknown as FakeAdapter };
}

const kinds = (store: AgentStore, id: string) => store.events(id, 0, 1000).map((e) => e.kind);

describe("native runner", () => {
  test("a finished turn with a fleet-result completes the run, records the session and a model call", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      {
        run: (sink) => {
          sink.session("sess-1");
          sink.text("working");
          sink.toolStart("t1", "Bash");
          sink.toolEnd("t1", false);
          sink.modelCall({
            input: 1200,
            output: 80,
            reasoning: null,
            cacheRead: 1000,
            cacheWrite: 0,
          });
        },
        result: {
          status: "completed",
          reply: block({ status: "done", summary: "ok", files: ["a.ts"] }),
          model: "claude-opus-5-5",
        },
      },
    ]);
    const status = await runNative(id, { store, adapter: a.factory, dirtyState: () => null });
    expect(status).toBe("completed");
    const row = store.getRun(id);
    expect(row?.outcome).toBe("success");
    expect(row?.model).toBe("claude-opus-5-5");
    expect(JSON.parse(row?.result_json ?? "{}").summary).toBe("ok");
    expect(kinds(store, id)).toEqual(
      expect.arrayContaining([
        "native-session",
        "tool-call",
        "tool-result",
        "model-call",
        "result",
      ]),
    );
    // the directive asks for the fleet-result block
    expect(a.get().inputs[0]?.text).toContain("```fleet-result");
    expect(a.get().inputs[0]?.session).toBeNull();
  });

  test("a missing fleet-result block gets one nudge in the same session", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      {
        run: (s) => s.session("s1"),
        result: { status: "completed", reply: "I did it but forgot the block" },
      },
      {
        result: {
          status: "completed",
          reply: block({ status: "done", summary: "fixed block", files: [] }),
        },
      },
    ]);
    expect(await runNative(id, { store, adapter: a.factory, dirtyState: () => null })).toBe(
      "completed",
    );
    expect(a.get().inputs[1]?.session).toBe("s1");
    expect(a.get().inputs[1]?.text).toContain("did not end with a valid fleet-result block");
    expect(JSON.parse(store.getRun(id)?.result_json ?? "{}").summary).toBe("fixed block");
  });

  test("no block even after the nudge → completed with outcome unknown, reply kept", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      { run: (s) => s.session("s1"), result: { status: "completed", reply: "no block" } },
      { result: { status: "completed", reply: "still none" } },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: () => null });
    const row = store.getRun(id);
    expect(row?.outcome).toBe("unknown");
    expect(JSON.parse(row?.result_json ?? "{}").submitted).toBe(false);
  });

  test("needs-input → completed/partial with a blocked result (Fleet holds the job), agent not marked alive", async () => {
    const { store, id } = setup({ provider: "codex" });
    const a = adapterFor([
      { result: { status: "needs-input", reply: "", error: "codex asked for user input" } },
    ]);
    await runNative(id, { store, adapter: a.factory });
    const row = store.getRun(id);
    expect(row?.status).toBe("completed");
    expect(row?.outcome).toBe("partial");
    expect(JSON.parse(row?.result_json ?? "{}").status).toBe("blocked");
    expect(JSON.parse(row?.result_json ?? "{}").agentAlive).toBeUndefined();
  });

  test("a capacity error is reported as rate_limit so Fleet treats it as a provider outage", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      { result: { status: "failed", reply: "", error: "API Error: 429 Too Many Requests" } },
    ]);
    expect(await runNative(id, { store, adapter: a.factory })).toBe("failed");
    expect(store.getRun(id)?.error).toStartWith("rate_limit: ");
  });

  test("cancel stops the agent; an unstoppable agent turns into a blocked result instead", async () => {
    for (const stoppable of [true, false]) {
      const { store, id } = setup();
      const a = adapterFor([{ hang: true, stoppable }]);
      const ctl = new AbortController();
      const p = runNative(id, { store, adapter: a.factory, signal: ctl.signal });
      await Bun.sleep(20);
      ctl.abort();
      await p;
      const row = store.getRun(id);
      expect(a.get().stops).toBe(1);
      if (stoppable) expect(row?.status).toBe("cancelled");
      else {
        expect(row?.status).toBe("completed");
        expect(JSON.parse(row?.result_json ?? "{}")).toMatchObject({
          status: "blocked",
          agentAlive: true,
        });
      }
    }
  });

  test("the run's time budget stops the agent and fails the run as a timeout", async () => {
    const { store, id } = setup({ timeoutMs: 50 });
    const a = adapterFor([{ hang: true }]);
    expect(await runNative(id, { store, adapter: a.factory })).toBe("failed");
    expect(store.getRun(id)?.error).toStartWith("timeout:");
    expect(a.get().stops).toBe(1);
  });

  test("read-only stage: files only read are dropped, files really changed fail the result", async () => {
    let state = new Map<string, string>([["seen.ts", "h1"]]);
    const dirty = () => new Map(state);
    const { store, id } = setup({ policy: { writePaths: [], findings: true } });
    const a = adapterFor([
      {
        run: () => {
          state = new Map([
            ["seen.ts", "h1"],
            ["changed.ts", "h2"],
          ]);
        },
        result: {
          status: "completed",
          reply: block({
            status: "done",
            summary: "review",
            files: ["seen.ts", "changed.ts"],
            findings: [finding],
          }),
        },
      },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: dirty });
    const res = JSON.parse(store.getRun(id)?.result_json ?? "{}");
    expect(res.status).toBe("failed");
    expect(res.details).toContain("changed.ts");
    expect(res.details).not.toContain("seen.ts,");
    expect(kinds(store, id)).toContain("native-readonly-changes");
  });

  test("a follow-up resumes the agent's session with only the new message", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      {
        run: (s) => s.session("s-keep"),
        result: { status: "completed", reply: block({ status: "done", summary: "1", files: [] }) },
      },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: () => null });
    const row = store.getRun(id);
    const msgs = JSON.parse(row?.messages_json ?? "[]");
    msgs.push({ role: "user", content: [{ type: "text", text: "Now also do B." }] });
    store.updateRun(id, {
      status: "queued",
      messages_json: JSON.stringify(msgs),
      result_json: null,
      outcome: null,
      ended_at: null,
    });
    const b = adapterFor([
      {
        result: { status: "completed", reply: block({ status: "done", summary: "2", files: [] }) },
      },
    ]);
    await runNative(id, { store, adapter: b.factory, dirtyState: () => null });
    expect(b.get().inputs[0]?.session).toBe("s-keep");
    expect(b.get().inputs[0]?.text).toStartWith("Now also do B.");
    expect(b.get().inputs[0]?.text).not.toContain("Do the task.");
  });

  test("a reply that only relays the plan's limit, twice, fails as rate_limit", async () => {
    const quota =
      "\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 19h.\n";
    const { store, id } = setup({ provider: "acp", model: "agy" });
    const a = adapterFor([
      { run: (s) => s.session("S"), result: { status: "completed", reply: quota } },
      { result: { status: "completed", reply: quota } },
    ]);
    expect(
      await runNative(id, {
        store,
        adapter: a.factory,
        env: { OPENSEEK_ACP_AGENTS: "/nonexistent.json" },
      }),
    ).toBe("failed");
    expect(store.getRun(id)?.error).toStartWith("rate_limit: ");
    expect(a.get().inputs.length).toBe(2);
  });

  test("a normal reply that merely mentions timeouts or rate limits still gets its nudge", async () => {
    for (const reply of [
      "Fixed the bug where the request timed out.",
      "Added rate-limit middleware; try again later works.",
    ]) {
      const { store, id } = setup();
      const a = adapterFor([
        { run: (s) => s.session("s"), result: { status: "completed", reply } },
        {
          result: {
            status: "completed",
            reply: block({ status: "done", summary: "ok", files: [] }),
          },
        },
      ]);
      expect(await runNative(id, { store, adapter: a.factory, dirtyState: () => null })).toBe(
        "completed",
      );
      expect(a.get().inputs.length).toBe(2);
    }
  });

  test("a limit-only reply from a turn that used tools is not taken for an outage", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      {
        run: (s) => {
          s.session("s");
          s.toolStart("t", "Bash");
          s.toolEnd("t", false);
        },
        result: { status: "completed", reply: "usage limit reached" },
      },
      {
        result: { status: "completed", reply: block({ status: "done", summary: "ok", files: [] }) },
      },
    ]);
    expect(await runNative(id, { store, adapter: a.factory, dirtyState: () => null })).toBe(
      "completed",
    );
  });

  test("capacity reported as an RPC error (adapter rejects) is rate_limit", async () => {
    const { store, id } = setup({ provider: "codex" });
    const a = adapterFor([{ throws: new Error("turn/start: You've hit your usage limit.") }]);
    expect(await runNative(id, { store, adapter: a.factory })).toBe("failed");
    expect(store.getRun(id)?.error).toStartWith("rate_limit: ");
    expect(a.get().stops).toBe(1);
  });

  test("an adapter that fails and cannot be stopped turns into a blocked hold", async () => {
    const { store, id } = setup();
    const a = adapterFor([{ throws: new Error("boom"), stoppable: false }]);
    await runNative(id, { store, adapter: a.factory });
    const row = store.getRun(id);
    expect(a.get().stops).toBe(1);
    expect(row?.status).toBe("completed");
    expect(JSON.parse(row?.result_json ?? "{}").status).toBe("blocked");
    expect(JSON.parse(row?.result_json ?? "{}").agentAlive).toBe(true);
  });

  test("processes that survive a finished turn turn it into a blocked hold", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      {
        result: {
          status: "completed",
          reply: block({ status: "done", summary: "ok", files: [] }),
          survivors: true,
        },
      },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: () => null });
    expect(JSON.parse(store.getRun(id)?.result_json ?? "{}").status).toBe("blocked");
  });

  test("an agent-chosen default model is recorded as the real id, never as a display label", async () => {
    const { store, id } = setup({ provider: "codex" });
    const a = adapterFor([
      {
        run: (s) => s.session("th"),
        result: { status: "completed", reply: block({ status: "done", summary: "1", files: [] }) },
      },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: () => null });
    expect(a.get().spec.model).toBeNull();
    expect(store.getRun(id)?.model).toBeNull();
    const b = adapterFor([
      {
        result: {
          status: "completed",
          reply: block({ status: "done", summary: "2", files: [] }),
          model: "gpt-6.1-sol",
        },
      },
    ]);
    await runNative(id, { store, adapter: b.factory, dirtyState: () => null });
    expect(b.get().spec.model).toBeNull();
    expect(store.getRun(id)?.model).toBe("gpt-6.1-sol");
  });

  test("an ACP run keeps its <agent> model so a follow-up still finds the agent", async () => {
    const env = { OPENSEEK_ACP_AGENTS: "/nonexistent.json" };
    const { store, id } = setup({ provider: "acp", model: "grok" });
    const a = adapterFor([
      {
        run: (s) => s.session("S"),
        result: {
          status: "completed",
          reply: block({ status: "done", summary: "1", files: [] }),
          model: "grok-4.7",
        },
      },
    ]);
    await runNative(id, { store, adapter: a.factory, dirtyState: () => null, env });
    expect(store.getRun(id)?.model).toBe("grok");
  });

  test("an adapter crash fails the run; a missing CLI is labelled provider:", async () => {
    const { store, id } = setup();
    const a = adapterFor([
      { throws: Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }) },
    ]);
    expect(await runNative(id, { store, adapter: a.factory })).toBe("failed");
    expect(store.getRun(id)?.error).toStartWith("provider: native claude error");
  });

  test("an unknown ACP agent fails before anything starts", async () => {
    const { store, id } = setup({ provider: "acp", model: "nosuchagent" });
    const a = adapterFor([]);
    expect(
      await runNative(id, {
        store,
        adapter: a.factory,
        env: { OPENSEEK_ACP_AGENTS: "/nonexistent.json" },
      }),
    ).toBe("failed");
    expect(store.getRun(id)?.error).toContain("acp model must be <agent>");
    expect(a.get()).toBeNull();
  });

  test("osp: task start/end and a model span with tokens and first-token latency", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: string, init: { body: string }) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return new Response("{}");
    }) as unknown as typeof fetch;
    let t = 1000;
    const { store, id } = setup();
    const a = adapterFor([
      {
        run: (sink) => {
          t = 1500;
          sink.text("first");
          t = 2000;
          sink.modelCall({
            input: 500,
            output: 40,
            reasoning: null,
            cacheRead: 300,
            cacheWrite: 10,
          });
        },
        result: { status: "completed", reply: block({ status: "done", summary: "ok", files: [] }) },
      },
    ]);
    await runNative(id, {
      store,
      adapter: a.factory,
      dirtyState: () => null,
      osp: { url: "http://osp", client: "openseek" },
      fetchFn,
      now: () => t,
    });
    const span = posts.find((p) => p.url.endsWith("/_osp/span"))?.body;
    expect(span?.kind).toBe("model");
    expect(span?.input_tokens).toBe(500);
    expect(span?.cache_read_tokens).toBe(300);
    expect(span?.ttft_ms).toBe(500);
    expect(span?.execution_id).toBe(`openseek:${id}`);
    const tasks = posts.filter((p) => p.url.endsWith("/_osp/task")).map((p) => p.body.status);
    expect(tasks).toEqual(["running", "completed"]);
  });
});
