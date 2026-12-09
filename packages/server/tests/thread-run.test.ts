import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyTool, openTaskStore } from "@openseek/tool";
import { z } from "zod";
import { toolCallChunks } from "../../session/src/mock-provider.ts";
import { createApp, type AppDeps } from "../src/app.ts";
import { exposureError, startServer } from "../src/serve.ts";
import type { ServerConfig, ThreadRecord } from "../src/types.ts";
import { type MockAgent, mockAgent, parseSse, post, reply } from "./helpers.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "osk-thread-run-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(mock: MockAgent, cfg: ServerConfig = {}, deps: AppDeps = {}) {
  const taskStore = openTaskStore(":memory:");
  let n = 0;
  return createApp({ taskStore, threadsDb: ":memory:", agent: mock.agent, ...cfg }, { taskStore, idGen: () => `th_${++n}`, ...deps });
}

type App = ReturnType<typeof createApp>;
const newThread = async (app: App) => ((await (await app.fetch(post("/v1/threads", {}))).json()) as { threadId: string }).threadId;
const getThread = async (app: App, id: string) => (await (await app.fetch(new Request(`http://localhost/v1/threads/${id}`))).json()) as ThreadRecord;

async function say(app: App, id: string, content: string, extra: object = {}) {
  const res = await app.fetch(post(`/v1/threads/${id}/messages`, { content, ...extra }));
  expect(res.status).toBe(200);
  return parseSse(await res.text());
}

/** Writes input.text to input.path, resolved against cwd like the real write tool. */
function writeTool(calls: string[] = []): AnyTool {
  return {
    name: "write",
    description: "write a file",
    inputSchema: z.object({ path: z.string(), text: z.string() }),
    permission: "ask",
    async call(input: { path: string; text: string }, ctx: { cwd: string }) {
      const target = input.path.startsWith("/") ? input.path : join(ctx.cwd, input.path);
      calls.push(target);
      writeFileSync(target, input.text);
      return { kind: "text", text: `wrote ${input.path}` };
    },
  } as unknown as AnyTool;
}

describe("a real turn", () => {
  test("streams the model's text and persists both sides", async () => {
    const app = setup(mockAgent([reply("hello there")]));
    const id = await newThread(app);
    const ev = await say(app, id, "hi");
    expect(ev.map((e) => e.event)).toEqual(["thread.id", "text-delta", "turn-end", "message.complete", "done"]);
    expect(ev[0]?.data).toBe(id);
    expect(JSON.parse(ev[1]?.data ?? "")).toEqual({ delta: "hello there" });
    expect(JSON.parse(ev[3]?.data ?? "")).toEqual({ text: "hello there" });
    expect(ev[4]?.data).toBe("[DONE]");
    const t = await getThread(app, id);
    expect(t.messages.map((m) => [m.role, m.text])).toEqual([["user", "hi"], ["assistant", "hello there"]]);
    expect(t.wire?.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("accepts the original `text` field too", async () => {
    const app = setup(mockAgent([reply("ok")]));
    const id = await newThread(app);
    const res = await app.fetch(post(`/v1/threads/${id}/messages`, { text: "hi" }));
    expect(res.status).toBe(200);
    await res.text();
    expect((await getThread(app, id)).messages[0]?.text).toBe("hi");
  });

  test("the next turn replays history and the system texts", async () => {
    const mock = mockAgent([reply("first answer"), reply("second answer")], { system: ["SYSTEM-RULES"] });
    const app = setup(mock);
    const id = await newThread(app);
    await say(app, id, "question one");
    await say(app, id, "question two");
    const second = JSON.stringify(mock.promptLog()[1]);
    for (const s of ["SYSTEM-RULES", "question one", "first answer", "question two"]) expect(second).toContain(s);
    expect((await getThread(app, id)).wire?.some((m) => JSON.stringify(m).includes("SYSTEM-RULES"))).toBe(false);
  });

  test("runs a tool in the configured cwd and keeps calls and results in history", async () => {
    const cwd = mkdtempSync(join(dir, "cwd-"));
    const mock = mockAgent([toolCallChunks("write", { path: "note.txt", text: "from tool" }), reply("done"), reply("again")], { cwd, tools: new Map([["write", writeTool()]]) });
    const app = setup(mock);
    const id = await newThread(app);
    const ev = await say(app, id, "write it");
    expect(ev.map((e) => e.event)).toEqual(["thread.id", "tool-call", "tool-result", "text-delta", "turn-end", "message.complete", "done"]);
    expect(JSON.parse(ev[1]?.data ?? "").call.name).toBe("write");
    expect(JSON.parse(ev[2]?.data ?? "").result.result.text).toBe("wrote note.txt");
    expect(readFileSync(join(cwd, "note.txt"), "utf8")).toBe("from tool");
    expect((await getThread(app, id)).wire?.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    await say(app, id, "and now?");
    expect(JSON.stringify(mock.promptLog()[2])).toContain("wrote note.txt");
  });

  test("the default policy refuses a write outside cwd, even in yolo", async () => {
    const cwd = mkdtempSync(join(dir, "cwd-"));
    const outside = join(mkdtempSync(join(dir, "other-")), "x.txt");
    const calls: string[] = [];
    const mock = mockAgent([toolCallChunks("write", { path: outside, text: "no" }), reply("ok")], { cwd, tools: new Map([["write", writeTool(calls)]]) });
    const app = setup(mock);
    const ev = await say(app, await newThread(app), "escape", { mode: "yolo" });
    const result = JSON.parse(ev.find((e) => e.event === "tool-result")?.data ?? "").result.result;
    expect(result.kind).toBe("error");
    expect(calls).toEqual([]);
    expect(existsSync(outside)).toBe(false);
  });

  test("interactive tools are not offered; plan mode strips write tools", async () => {
    const tool = (name: string, permission: string) => ({ name, description: name, inputSchema: z.object({}), permission, call: async () => ({ kind: "text", text: "" }) }) as unknown as AnyTool;
    const tools = new Map([
      ["ask_user_question", tool("ask_user_question", "auto")],
      ["read_it", tool("read_it", "auto")],
      ["write_it", tool("write_it", "deny-in-plan")],
    ]);
    const offered: string[][] = [];
    const mock = mockAgent([reply("a"), reply("b")], { tools });
    const client = mock.agent.provider.createClient;
    // biome-ignore lint/suspicious/noExplicitAny: wrapping the structural mock model.
    (mock.agent.provider as any).createClient = (...a: Parameters<typeof client>) => {
      // biome-ignore lint/suspicious/noExplicitAny: wrapping the structural mock model.
      const m = (client as any)(...a);
      return {
        ...m,
        // biome-ignore lint/suspicious/noExplicitAny: forwarding SDK call options.
        doStream: (o: any) => {
          offered.push((o.tools ?? []).map((t: { name: string }) => t.name).sort());
          return m.doStream(o);
        },
      };
    };
    const app = setup(mock);
    const id = await newThread(app);
    await say(app, id, "x");
    await say(app, id, "y", { mode: "plan" });
    expect(offered).toEqual([["read_it", "write_it"], ["read_it"]]);
  });

  test("usage accumulates on the thread", async () => {
    const usage = { inputTokens: { total: 7 }, outputTokens: { total: 3 } };
    const withUsage = (t: string) => reply(t).map((c) => (c.type === "finish" ? { ...c, usage } : c));
    const app = setup(mockAgent([withUsage("a"), withUsage("b")]));
    const id = await newThread(app);
    expect((await say(app, id, "x")).map((e) => e.event)).toContain("usage-update");
    await say(app, id, "y");
    const t = await getThread(app, id);
    expect([t.usage.totalIn, t.usage.totalOut]).toEqual([14, 6]);
  });

  test("the model override reaches the provider; an unconfigured provider is refused", async () => {
    const mock = mockAgent([reply("a")]);
    const app = setup(mock);
    const id = await newThread(app);
    await say(app, id, "x", { model: "other-model", provider: "mock" });
    expect(mock.models).toEqual(["other-model"]);
    for (const bad of [{ provider: "xai" }, { mode: "root" }, { reasoningEffort: "ultra" }, { model: "" }]) {
      expect((await app.fetch(post(`/v1/threads/${id}/messages`, { content: "x", ...bad }))).status).toBe(400);
    }
  });
});

describe("failure and cancel", () => {
  test("a provider error is reported and rolls the turn back, so a retry does not repeat it", async () => {
    const mock = mockAgent([new Error("model exploded"), reply("recovered")]);
    const app = setup(mock);
    const id = await newThread(app);
    const ev = await say(app, id, "q");
    expect(ev.map((e) => e.event)).toEqual(["thread.id", "error", "done"]);
    expect(JSON.parse(ev[1]?.data ?? "").message).toContain("model exploded");
    const t = await getThread(app, id);
    expect(t.messages).toEqual([]);
    expect(t.wire).toEqual([]);
    await say(app, id, "q");
    expect((await getThread(app, id)).messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect((JSON.stringify(mock.promptLog().at(-1)).match(/"q"/g) ?? []).length).toBe(1);
  });

  test("closing the stream aborts the turn, keeps the partial text and frees the thread", async () => {
    const seen: { signal?: AbortSignal } = {};
    const mock = mockAgent([]);
    // biome-ignore lint/suspicious/noExplicitAny: structural mock model.
    const hanging: any = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "m",
      supportedUrls: {},
      // biome-ignore lint/suspicious/noExplicitAny: forwarding SDK call options.
      async doStream(o: any) {
        seen.signal = o.abortSignal;
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: "stream-start", warnings: [] });
              c.enqueue({ type: "text-start", id: "t" });
              c.enqueue({ type: "text-delta", id: "t", delta: "partial words" });
              o.abortSignal?.addEventListener("abort", () => {
                const e = new Error("aborted");
                e.name = "AbortError";
                c.error(e);
              });
            },
          }),
        };
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural mock provider.
    (mock.agent.provider as any).createClient = () => hanging;
    const app = setup(mock);
    const id = await newThread(app);
    const res = await app.fetch(post(`/v1/threads/${id}/messages`, { content: "go" }));
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let got = "";
    const dec = new TextDecoder();
    while (!got.includes("partial words")) got += dec.decode((await reader.read()).value);

    // Mid-turn: a second message on this thread is refused.
    expect((await app.fetch(post(`/v1/threads/${id}/messages`, { content: "again" }))).status).toBe(409);

    await reader.cancel();
    for (let i = 0; i < 100 && !seen.signal?.aborted; i++) await Bun.sleep(10);
    expect(seen.signal?.aborted).toBe(true);
    let t = await getThread(app, id);
    for (let i = 0; i < 100 && t.messages.length < 2; i++) {
      await Bun.sleep(10);
      t = await getThread(app, id);
    }
    expect(t.messages.map((m) => [m.role, m.text])).toEqual([["user", "go"], ["assistant", "partial words"]]);
    // biome-ignore lint/suspicious/noExplicitAny: structural mock provider.
    (mock.agent.provider as any).createClient = () => mockAgent([reply("fresh")]).agent.provider.createClient("m", {} as never);
    const next = await app.fetch(post(`/v1/threads/${id}/messages`, { content: "after" }));
    expect(next.status).toBe(200);
    await next.text();
  });

  test("heartbeats are comment frames that SSE parsers skip", async () => {
    const mock = mockAgent([]);
    // biome-ignore lint/suspicious/noExplicitAny: structural mock model.
    const slow: any = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "m",
      supportedUrls: {},
      async doStream() {
        await Bun.sleep(80);
        return { stream: new ReadableStream({ start: (c) => { for (const x of reply("late")) c.enqueue(x); c.close(); } }) };
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural mock provider.
    (mock.agent.provider as any).createClient = () => slow;
    const app = setup(mock, {}, { heartbeatMs: 10 });
    const res = await app.fetch(post(`/v1/threads/${await newThread(app)}/messages`, { content: "x" }));
    const raw = await res.text();
    expect(raw).toContain(": ping");
    expect(parseSse(raw).map((e) => e.event)).toContain("message.complete");
  });
});

describe("who may call it", () => {
  test("no agent configured answers 503 with the reason, and threads still work", async () => {
    const taskStore = openTaskStore(":memory:");
    const app = createApp({ taskStore, threadsDb: ":memory:", agentUnavailable: "no API key" }, { taskStore, idGen: () => "th_1" });
    const id = await newThread(app);
    const res = await app.fetch(post(`/v1/threads/${id}/messages`, { content: "x" }));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain("no API key");
    expect((await getThread(app, id)).messages).toEqual([]);
  });

  test("a foreign browser origin cannot start a turn, including a text/plain simple request", async () => {
    const mock = mockAgent([reply("no")]);
    const app = setup(mock);
    const id = await newThread(app);
    const res = await app.fetch(
      new Request(`http://localhost/v1/threads/${id}/messages`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "content-type": "text/plain" },
        body: JSON.stringify({ content: "rm everything" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(mock.promptLog()).toEqual([]);
    const preflight = await app.fetch(new Request("http://localhost/v1/threads", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }));
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  test("an allowed origin works", async () => {
    const app = setup(mockAgent([reply("yes")]), { corsOrigins: ["https://app.dev"] });
    const id = await newThread(app);
    const res = await app.fetch(post(`/v1/threads/${id}/messages`, { content: "x" }, { Origin: "https://app.dev" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.dev");
    await res.text();
  });

  test("without a token, a non-loopback Host is refused (DNS rebinding)", async () => {
    const app = setup(mockAgent([reply("no")]));
    expect((await app.fetch(new Request("http://evil.example:7117/v1/threads", { method: "POST" }))).status).toBe(403);
    expect((await app.fetch(new Request("http://127.0.0.1:7117/v1/threads", { method: "POST" }))).status).toBe(201);
    expect((await app.fetch(new Request("http://[::1]:7117/v1/threads", { method: "POST" }))).status).toBe(201);
    expect((await app.fetch(new Request("http://evil.example/healthz"))).status).toBe(200);
  });

  test("a token gates /v1/* and lifts the loopback rule", async () => {
    const app = setup(mockAgent([reply("ok")]), { authToken: "s3cret" });
    const at = (auth?: string) => new Request("http://10.0.0.5:7117/v1/threads", { method: "POST", headers: auth ? { Authorization: auth } : {} });
    expect((await app.fetch(at())).status).toBe(401);
    expect((await app.fetch(at("Bearer wrong"))).status).toBe(401);
    expect((await app.fetch(at("Bearer s3cret"))).status).toBe(201);
    expect((await app.fetch(new Request("http://10.0.0.5:7117/healthz"))).status).toBe(200);
  });

  test("startServer refuses to expose an unauthenticated agent", () => {
    const { agent } = mockAgent([]);
    expect(exposureError({ agent, host: "0.0.0.0" })).toContain("OPENSEEK_SERVER_TOKEN");
    expect(exposureError({ agent, corsOrigins: ["*"] })).toContain("OPENSEEK_SERVER_TOKEN");
    expect(exposureError({ agent })).toBeNull();
    expect(exposureError({ agent, host: "0.0.0.0", authToken: "t" })).toBeNull();
    expect(exposureError({ host: "0.0.0.0" })).toBeNull();
    expect(() => startServer({ agent, host: "0.0.0.0", threadsDb: ":memory:" })).toThrow(/refusing to bind/);
  });
});

describe("over a real socket", () => {
  test("a turn runs end to end through Bun.serve and survives a restart", async () => {
    const threadsDb = join(dir, "threads.sqlite");
    const taskStore = openTaskStore(":memory:");
    const mock = mockAgent([reply("over the wire")]);
    const a = startServer({ agent: mock.agent, port: 0, threadsDb, taskStore });
    const base = `http://127.0.0.1:${a.port}`;
    const { threadId } = (await (await fetch(`${base}/v1/threads`, { method: "POST" })).json()) as { threadId: string };
    const res = await fetch(`${base}/v1/threads/${threadId}/messages`, { method: "POST", body: JSON.stringify({ content: "hi" }) });
    expect(parseSse(await res.text()).map((e) => e.event)).toContain("message.complete");
    await a.stop();

    const b = startServer({ agent: mock.agent, port: 0, threadsDb, taskStore });
    const t = (await (await fetch(`http://127.0.0.1:${b.port}/v1/threads/${threadId}`)).json()) as ThreadRecord;
    expect(t.messages.map((m) => m.text)).toEqual(["hi", "over the wire"]);
    await b.stop();
  });
});
