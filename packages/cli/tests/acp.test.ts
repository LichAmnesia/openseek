import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { LLMProvider } from "@openseek/provider";
import type { RunOptions, SessionState, StreamEvent } from "@openseek/session";
import type { AnyTool } from "@openseek/tool";
import { type AcpDeps, acpApp, type McpHandle, OpenSeekAcp } from "../src/acp/agent.ts";
import {
  approvalKey,
  mcpConfigsFromAcp,
  planEntries,
  promptText,
  sessionMcpConfigs,
  toolKind,
  toolLocations,
  toolResultContent,
  toolTitle,
} from "../src/acp/convert.ts";

type Script = (state: SessionState, opts: RunOptions) => AsyncGenerator<StreamEvent, void, void>;

const provider = {
  id: "fake",
  protocol: "openai",
  defaultModel: "m1",
  availableModels: [{ id: "m1" }, { id: "m2" }],
  capability: () => ({}),
  createClient: () => {
    throw new Error("not used");
  },
} as unknown as LLMProvider;

const tool = (permission: "auto" | "ask" | "deny-in-plan") =>
  ({ permission }) as unknown as AnyTool;
const TOOLS = () =>
  new Map<string, AnyTool>([
    ["read", tool("auto")],
    ["grep", tool("auto")],
    ["bash", tool("ask")],
    ["write", tool("deny-in-plan")],
    ["send_message", tool("ask")],
    ["agent_spawn", tool("ask")],
    ["ask_user_question", tool("auto")],
    ["exit_plan_mode", tool("auto")],
    ["mcp", tool("auto")],
    ["web_browser", tool("auto")],
  ]);

const dir = () => mkdtempSync(join(tmpdir(), "acp-"));
const REPO = dir();
const WITH_AGENTS = dir();

interface Seen {
  states: SessionState[];
  opts: RunOptions[];
}

function makeAgent(script: Script, extra: Partial<AcpDeps> = {}) {
  const seen: Seen = { states: [], opts: [] };
  const agent = new OpenSeekAcp({
    version: "test",
    loadConfig: () => ({ provider: "fake", model: "m1" }),
    resolveProvider: () => provider,
    tools: TOOLS,
    agentsContext: (cwd) => (cwd === WITH_AGENTS ? "Project rules: be terse." : null),
    run: (state, opts) => {
      seen.states.push({ ...state, messages: [...state.messages] });
      seen.opts.push(opts);
      return script(state, opts);
    },
    newId: (() => {
      let n = 0;
      return () => `s${++n}`;
    })(),
    ...extra,
  });
  return { agent, seen };
}

type Update = acp.SessionNotification["update"];
type Wire = { kind: "update"; u: Update } | { kind: "permission"; p: acp.RequestPermissionRequest };

/** Connect an in-process ACP client to the agent and run `op`. `wire` records updates and permission requests in order. */
async function withClient<T>(
  agent: OpenSeekAcp,
  op: (ctx: acp.ClientContext, updates: Update[], wire: Wire[]) => Promise<T>,
  permission: (
    p: acp.RequestPermissionRequest,
  ) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse> = () => ({
    outcome: { outcome: "selected", optionId: "allow" },
  }),
): Promise<T> {
  const updates: Update[] = [];
  const wire: Wire[] = [];
  return acp
    .client({ name: "test-client" })
    .onNotification("session/update", (c) => {
      updates.push(c.params.update);
      wire.push({ kind: "update", u: c.params.update });
    })
    .onRequest("session/request_permission", (c) => {
      wire.push({ kind: "permission", p: c.params });
      return permission(c.params);
    })
    .connectWith(acpApp(agent), async (ctx) => {
      await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      return op(ctx, updates, wire);
    });
}

const turn = (text: string): StreamEvent => ({
  type: "assistant-turn",
  messages: [{ role: "assistant", content: [{ type: "text", text }] }],
});
const newSession = (ctx: acp.ClientContext, cwd = REPO, mcpServers: acp.McpServer[] = []) =>
  ctx.request(acp.methods.agent.session.new, { cwd, mcpServers });
const prompt = (ctx: acp.ClientContext, sessionId: string, text: string) =>
  ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

describe("initialize and sessions", () => {
  test("advertises v1, embedded context, SSE-only MCP and agent info", async () => {
    const { agent } = makeAgent(async function* () {});
    const init = await acp.client({ name: "c" }).connectWith(acpApp(agent), (ctx) =>
      ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      }),
    );
    expect(init.protocolVersion).toBe(acp.PROTOCOL_VERSION);
    expect(init.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
    expect(init.agentCapabilities?.mcpCapabilities).toEqual({ http: false, sse: true });
    expect(init.agentCapabilities?.sessionCapabilities?.close).toEqual({});
    expect(init.agentInfo?.name).toBe("openseek");
  });

  test("new session: modes, options, AGENTS.md as context; relative and missing cwd refused; unknown session", async () => {
    const { agent, seen } = makeAgent(async function* () {
      yield turn("ok");
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx, WITH_AGENTS);
      expect(s.modes?.availableModes.map((m) => m.id)).toEqual(["agent", "plan", "yolo"]);
      const model = s.configOptions?.find((o) => o.id === "model") as {
        currentValue: string;
        options: { value: string }[];
      };
      expect(model.options.map((o) => o.value)).toEqual(["m1", "m2"]);
      await prompt(ctx, s.sessionId, "hi");
      expect(seen.states[0]?.messages[0]).toMatchObject({
        role: "system",
        content: [{ text: "Project rules: be terse." }],
      });
      await expect(newSession(ctx, "relative/dir")).rejects.toThrow(/absolute/);
      await expect(newSession(ctx, "/definitely/not/here")).rejects.toThrow(/not a directory/);
      await expect(prompt(ctx, "nope", "x")).rejects.toThrow();
    });
  });

  test("per-session MCP: client servers reach mcpFor, its router reaches the run, close shuts it down", async () => {
    const calls: { cwd: string; servers: acp.McpServer[] }[] = [];
    let closed = 0;
    const router = { fake: true } as unknown as McpHandle["router"];
    const { agent, seen } = makeAgent(
      async function* () {
        yield turn("ok");
      },
      {
        mcpFor: (cwd, servers) => {
          calls.push({ cwd, servers });
          return {
            router,
            ready: Promise.resolve(),
            close: async () => {
              closed += 1;
            },
          };
        },
      },
    );
    await withClient(agent, async (ctx) => {
      const servers: acp.McpServer[] = [{ name: "t3-code", command: "t3", args: ["mcp"], env: [] }];
      const s = await newSession(ctx, REPO, servers);
      await prompt(ctx, s.sessionId, "x");
      expect(calls).toEqual([{ cwd: REPO, servers }]);
      expect(seen.opts[0]?.mcpRouter).toBe(router);
      await ctx.request(acp.methods.agent.session.close, { sessionId: s.sessionId });
      expect(closed).toBe(1);
      await expect(prompt(ctx, s.sessionId, "after close")).rejects.toThrow();
    });
  });
});

describe("tools offered to the model", () => {
  test("interactive-only tools and agent_spawn are never offered; plan mode keeps only side-effect-free tools", async () => {
    const { agent, seen } = makeAgent(async function* () {
      yield turn("ok");
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      await prompt(ctx, s.sessionId, "agent mode");
      expect([...(seen.opts[0]?.tools.keys() ?? [])].sort()).toEqual([
        "bash",
        "grep",
        "mcp",
        "read",
        "send_message",
        "web_browser",
        "write",
      ]);
      // MCP servers and the browser can do anything: they ask first in ACP
      expect(seen.opts[0]?.tools.get("mcp")?.permission).toBe("ask");
      expect(seen.opts[0]?.tools.get("web_browser")?.permission).toBe("ask");
      await ctx.request(acp.methods.agent.session.setMode, {
        sessionId: s.sessionId,
        modeId: "plan",
      });
      await prompt(ctx, s.sessionId, "plan mode");
      expect([...(seen.opts[1]?.tools.keys() ?? [])].sort()).toEqual(["grep", "read"]);
    });
  });

  test("the workspace guard-rail policy and step cap are passed to every run", async () => {
    const policy = () => ({ allow: true }) as const;
    const { agent, seen } = makeAgent(
      async function* () {
        yield turn("ok");
      },
      { toolPolicy: () => policy },
    );
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      await ctx.request(acp.methods.agent.session.setMode, {
        sessionId: s.sessionId,
        modeId: "yolo",
      });
      await prompt(ctx, s.sessionId, "x");
      expect(seen.opts[0]?.toolPolicy).toBe(policy);
      expect(seen.opts[0]?.maxSteps).toBe(100);
    });
  });
});

describe("prompt turns", () => {
  test("streams thinking, text, tools with namespaced ids, diffs and real todo_write plans; history carries over", async () => {
    let call = 0;
    const { agent, seen } = makeAgent(async function* () {
      call += 1;
      if (call === 1) {
        yield { type: "thinking-delta", delta: "hmm" };
        yield {
          type: "tool-call",
          call: { id: "call_0", name: "read", input: { path: "src/a.ts", offset: 9 } },
        };
        yield {
          type: "tool-result",
          result: {
            id: "call_0",
            name: "read",
            result: { kind: "text", text: "export const a = 1;" },
          },
        };
        yield {
          type: "tool-call",
          call: { id: "call_1", name: "write", input: { path: "src/new.ts" } },
        };
        yield {
          type: "tool-result",
          result: {
            id: "call_1",
            name: "write",
            result: { kind: "diff", path: "src/new.ts", before: "", after: "x" },
          },
        };
        yield {
          type: "tool-call",
          call: {
            id: "call_2",
            name: "todo_write",
            input: { todos: [{ id: "1", text: "write tests", status: "done" }] },
          },
        };
        yield {
          type: "tool-result",
          result: { id: "call_2", name: "todo_write", result: { kind: "text", text: "ok" } },
        };
        yield { type: "text-delta", delta: "Done." };
        yield turn("Done.");
      } else {
        yield { type: "tool-call", call: { id: "call_0", name: "read", input: { path: "b.ts" } } };
        yield {
          type: "tool-result",
          result: { id: "call_0", name: "read", result: { kind: "text", text: "b" } },
        };
        yield { type: "text-delta", delta: "ok" };
        yield turn("second");
      }
      yield { type: "turn-end" };
    });
    await withClient(agent, async (ctx, updates) => {
      const s = await newSession(ctx);
      expect((await prompt(ctx, s.sessionId, "change a")).stopReason).toBe("end_turn");
      const read = updates.find(
        (u) => u.sessionUpdate === "tool_call" && u.toolCallId === "1:call_0",
      );
      expect(read).toMatchObject({
        title: "Read src/a.ts",
        kind: "read",
        locations: [{ path: join(REPO, "src/a.ts"), line: 10 }],
      });
      const diff = updates.find(
        (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "1:call_1",
      ) as { content: { oldText: unknown; path: string }[] };
      expect(diff.content[0]).toMatchObject({
        type: "diff",
        path: join(REPO, "src/new.ts"),
        oldText: null,
        newText: "x",
      });
      const plan = updates.find((u) => u.sessionUpdate === "plan") as { entries: acp.PlanEntry[] };
      expect(plan.entries).toEqual([
        { content: "write tests", status: "completed", priority: "medium" },
      ]);
      await prompt(ctx, s.sessionId, "again");
      // the model reused call_0: the client still sees distinct ids
      expect(
        updates
          .filter((u) => u.sessionUpdate === "tool_call")
          .map((u) => (u as { toolCallId: string }).toolCallId),
      ).toEqual(["1:call_0", "1:call_1", "1:call_2", "2:call_0"]);
      expect((seen.states[1]?.messages ?? []).map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "user",
      ]);
    });
  });

  test("approval tools: tool_call (pending) before the permission request, in_progress after approval", async () => {
    const { agent } = makeAgent(async function* (_s, opts) {
      // the AI SDK may ask for approval before the tool-call event reaches the consumer
      const ok = await opts.approveToolCall?.({
        id: "c1",
        name: "bash",
        input: { command: "ls" },
        permission: "ask",
      });
      yield { type: "tool-call", call: { id: "c1", name: "bash", input: { command: "ls" } } };
      if (ok)
        yield {
          type: "tool-result",
          result: { id: "c1", name: "bash", result: { kind: "text", text: "a.ts" } },
        };
      yield { type: "tool-call", call: { id: "c2", name: "write", input: { path: "x" } } };
      await opts.approveToolCall?.({
        id: "c2",
        name: "write",
        input: { path: "x" },
        permission: "deny-in-plan",
      });
      yield {
        type: "tool-result",
        result: { id: "c2", name: "write", result: { kind: "text", text: "ok" } },
      };
      yield turn("ok");
    });
    await withClient(agent, async (ctx, _u, wire) => {
      const s = await newSession(ctx);
      await prompt(ctx, s.sessionId, "go");
      const seq = wire.map((w) =>
        w.kind === "permission"
          ? `perm:${w.p.toolCall.toolCallId}`
          : `${w.u.sessionUpdate}:${(w.u as { toolCallId?: string }).toolCallId ?? ""}:${(w.u as { status?: string }).status ?? ""}`,
      );
      expect(seq.filter((x) => x.includes("1:c1"))).toEqual([
        "tool_call:1:c1:pending",
        "perm:1:c1",
        "tool_call_update:1:c1:in_progress",
        "tool_call_update:1:c1:completed",
      ]);
      // tool-call event first, approval second: still announced as pending, never shown running before approval
      expect(seq.filter((x) => x.includes("1:c2"))).toEqual([
        "tool_call:1:c2:pending",
        "perm:1:c2",
        "tool_call_update:1:c2:in_progress",
        "tool_call_update:1:c2:completed",
      ]);
    });
  });

  test("permissions: always-allow remembered per tool, reject, cancelled and malformed answers deny", async () => {
    const decisions: boolean[] = [];
    const { agent } = makeAgent(async function* (_s, opts) {
      const ask = async (id: string, name: string) =>
        decisions.push(
          (await opts.approveToolCall?.({ id, name, input: {}, permission: "ask" })) ?? true,
        );
      for (const id of ["a", "b"]) await ask(id, "bash");
      await ask("c", "write");
      await ask("d", "edit");
      await ask("e", "send_message");
      yield turn("ok");
    });
    const answers: unknown[] = [
      { outcome: { outcome: "selected", optionId: "always" } },
      { outcome: { outcome: "selected", optionId: "reject" } },
      { outcome: { outcome: "cancelled" } },
      { nonsense: true },
    ];
    await withClient(
      agent,
      async (ctx) => {
        const s = await newSession(ctx);
        await prompt(ctx, s.sessionId, "go");
      },
      () => answers.shift() as acp.RequestPermissionResponse,
    );
    expect(decisions).toEqual([true, true, false, false, false]);
  });

  test("a new prompt cancels the running one, waits for it, and a late permission answer never runs the tool", async () => {
    let releasePermission: (r: acp.RequestPermissionResponse) => void = () => {};
    let ran = false;
    let n = 0;
    const { agent, seen } = makeAgent(async function* (_s, opts) {
      n += 1;
      if (n === 1) {
        const ok = await opts.approveToolCall?.({
          id: "w",
          name: "write",
          input: { path: "w.txt" },
          permission: "deny-in-plan",
        });
        if (ok) ran = true;
        yield { type: "cancelled" };
        return;
      }
      yield turn("second answer");
    });
    await withClient(
      agent,
      async (ctx) => {
        const s = await newSession(ctx);
        const p1 = prompt(ctx, s.sessionId, "first");
        while (seen.states.length < 1) await Bun.sleep(5);
        await Bun.sleep(20);
        const p2 = prompt(ctx, s.sessionId, "second");
        expect((await p1).stopReason).toBe("cancelled");
        releasePermission({ outcome: { outcome: "selected", optionId: "allow" } }); // arrives after the cancel
        expect((await p2).stopReason).toBe("end_turn");
        await Bun.sleep(10);
        expect(ran).toBe(false);
        // the second turn continues from the first (with its cancelled-turn note): roles alternate
        expect((seen.states[1]?.messages ?? []).map((m) => m.role)).toEqual([
          "user",
          "assistant",
          "user",
        ]);
      },
      () =>
        new Promise<acp.RequestPermissionResponse>((r) => {
          releasePermission = r;
        }),
    );
  });

  test("three prompts at once: each cancels the one before; only the newest runs, after the first finished", async () => {
    let n = 0;
    const { agent, seen } = makeAgent(async function* (_s, opts) {
      n += 1;
      if (n === 1) {
        await new Promise<void>((r) =>
          opts.signal.addEventListener("abort", () => setTimeout(r, 30), { once: true }),
        );
        yield { type: "cancelled" };
        return;
      }
      yield turn(`answer ${n}`);
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      const p1 = prompt(ctx, s.sessionId, "one");
      while (seen.states.length < 1) await Bun.sleep(5);
      const p2 = prompt(ctx, s.sessionId, "two");
      const p3 = prompt(ctx, s.sessionId, "three");
      expect([(await p1).stopReason, (await p2).stopReason, (await p3).stopReason]).toEqual([
        "cancelled",
        "cancelled",
        "end_turn",
      ]);
      expect(seen.states).toHaveLength(2); // "two" never started
      const texts = (seen.states[1]?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => JSON.stringify(m.content));
      // "two" was cancelled before it started but stays in the history, in order
      expect(texts.length).toBe(3);
      expect(texts[1]).toContain("two");
      expect(texts[2]).toContain("three");
      expect((seen.states[1]?.messages ?? []).map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
      ]);
    });
  });

  test("session/cancel while a prompt waits for the previous one cancels the waiting prompt", async () => {
    let n = 0;
    const { agent, seen } = makeAgent(async function* (_s, opts) {
      n += 1;
      if (n === 1) {
        await new Promise<void>((r) =>
          opts.signal.addEventListener("abort", () => setTimeout(r, 50), { once: true }),
        );
        yield { type: "cancelled" };
        return;
      }
      yield turn("should not run");
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      const p1 = prompt(ctx, s.sessionId, "slow");
      while (seen.states.length < 1) await Bun.sleep(5);
      const p2 = prompt(ctx, s.sessionId, "second");
      await Bun.sleep(5);
      await ctx.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
      expect((await p1).stopReason).toBe("cancelled");
      expect((await p2).stopReason).toBe("cancelled");
      expect(seen.states).toHaveLength(1);
    });
  });

  test("an emptied todo list clears the client's plan", async () => {
    const { agent } = makeAgent(async function* () {
      yield { type: "tool-call", call: { id: "t", name: "todo_write", input: { todos: [] } } };
      yield {
        type: "tool-result",
        result: { id: "t", name: "todo_write", result: { kind: "text", text: "ok" } },
      };
      yield turn("ok");
    });
    await withClient(agent, async (ctx, updates) => {
      const s = await newSession(ctx);
      await prompt(ctx, s.sessionId, "x");
      expect(updates.find((u) => u.sessionUpdate === "plan")).toMatchObject({ entries: [] });
    });
  });

  test("session/cancel: stopReason cancelled, open tool calls end failed", async () => {
    const { agent, seen } = makeAgent(async function* (_s, opts) {
      yield { type: "tool-call", call: { id: "slow", name: "read", input: { path: "big" } } };
      await new Promise<void>((r) =>
        opts.signal.addEventListener("abort", () => r(), { once: true }),
      );
      yield { type: "cancelled" };
    });
    await withClient(agent, async (ctx, updates) => {
      const s = await newSession(ctx);
      const p = prompt(ctx, s.sessionId, "wait");
      while (!updates.some((u) => u.sessionUpdate === "tool_call")) await Bun.sleep(5);
      await ctx.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
      expect((await p).stopReason).toBe("cancelled");
      expect(
        updates.find((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "1:slow"),
      ).toMatchObject({ status: "failed" });
      expect(seen.opts[0]?.signal.aborted).toBe(true);
    });
  });

  test("an error is a JSON-RPC error, and the next prompt's history still alternates user/assistant", async () => {
    let n = 0;
    const { agent, seen } = makeAgent(async function* () {
      n += 1;
      if (n === 1) yield { type: "error", err: new Error("upstream 503: model unavailable") };
      else yield turn("ok");
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      await expect(prompt(ctx, s.sessionId, "x")).rejects.toThrow(/model unavailable/);
      await prompt(ctx, s.sessionId, "y");
      const msgs = seen.states[1]?.messages ?? [];
      expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(JSON.stringify(msgs[1])).toContain("turn failed: upstream 503");
    });
  });

  test("hitting the step cap is max_turn_requests, not end_turn", async () => {
    const { agent } = makeAgent(
      async function* () {
        for (const id of ["a", "b"]) {
          yield { type: "tool-call", call: { id, name: "read", input: { path: id } } };
          yield {
            type: "tool-result",
            result: { id, name: "read", result: { kind: "text", text: id } },
          };
        }
        yield turn("");
      },
      { maxSteps: 2 },
    );
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      expect((await prompt(ctx, s.sessionId, "x")).stopReason).toBe("max_turn_requests");
    });
  });

  test("mode and config options reach the run; bad values are refused", async () => {
    const { agent, seen } = makeAgent(async function* () {
      yield turn("ok");
    });
    await withClient(agent, async (ctx) => {
      const s = await newSession(ctx);
      await ctx.request(acp.methods.agent.session.setMode, {
        sessionId: s.sessionId,
        modeId: "plan",
      });
      const r = await ctx.request(acp.methods.agent.session.setConfigOption, {
        sessionId: s.sessionId,
        configId: "model",
        value: "m2",
      });
      expect(
        (r.configOptions.find((o) => o.id === "model") as { currentValue: string }).currentValue,
      ).toBe("m2");
      await ctx.request(acp.methods.agent.session.setConfigOption, {
        sessionId: s.sessionId,
        configId: "effort",
        value: "high",
      });
      await prompt(ctx, s.sessionId, "x");
      expect(seen.states[0]).toMatchObject({ mode: "plan", model: "m2", reasoningEffort: "high" });
      await expect(
        ctx.request(acp.methods.agent.session.setMode, { sessionId: s.sessionId, modeId: "chaos" }),
      ).rejects.toThrow();
      await expect(
        ctx.request(acp.methods.agent.session.setConfigOption, {
          sessionId: s.sessionId,
          configId: "model",
          value: "gpt-x",
        }),
      ).rejects.toThrow();
      await expect(
        ctx.request(acp.methods.agent.session.setConfigOption, {
          sessionId: s.sessionId,
          configId: "effort",
          value: "ultra",
        }),
      ).rejects.toThrow();
    });
  });
});

describe("MCP approvals", () => {
  test("titles name the server and tool; always-allow covers only that server's tool", async () => {
    const decisions: boolean[] = [];
    const { agent } = makeAgent(async function* (_s, opts) {
      const ask = async (id: string, server: string, t: string) =>
        decisions.push(
          (await opts.approveToolCall?.({
            id,
            name: "mcp",
            input: { server, tool: t },
            permission: "ask",
          })) ?? true,
        );
      await ask("a", "fs", "read_file"); // answered "always"
      await ask("b", "fs", "read_file"); // remembered: no question
      await ask("c", "fs", "write_file"); // a different tool: asked again, rejected
      yield turn("ok");
    });
    const answers = ["always", "reject"];
    const titles: string[] = [];
    const optionNames: string[] = [];
    await withClient(
      agent,
      async (ctx) => {
        const s = await newSession(ctx);
        await prompt(ctx, s.sessionId, "go");
      },
      (p) => {
        titles.push(p.toolCall.title ?? "");
        optionNames.push(p.options[1]?.name ?? "");
        return { outcome: { outcome: "selected", optionId: answers.shift() ?? "allow" } };
      },
    );
    expect(decisions).toEqual([true, true, false]);
    expect(titles).toEqual(["MCP fs.read_file", "MCP fs.write_file"]);
    expect(optionNames[0]).toBe("Always allow fs.read_file in this session");
    expect(approvalKey("bash", {})).toBe("bash");
    expect(toolTitle("web_browser", { op: "goto", url: "https://x.dev" })).toBe(
      "Browser goto https://x.dev",
    );
  });
});

describe("conversions", () => {
  test("prompt content: text, links, embedded files fenced safely, unsupported blocks", () => {
    const text = promptText([
      { type: "text", text: "Fix this" },
      { type: "resource_link", uri: "file:///repo/a.ts", name: "a.ts" },
      { type: "resource", resource: { uri: 'file:///repo/"b".md', text: "x\n```\ny" } },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(text).toContain("[a.ts](file:///repo/a.ts)");
    expect(text).toContain('File "file:///repo/\\"b\\".md":\n````\nx\n```\ny\n````');
    expect(text).toContain("[image content is not supported");
  });
  test("tool kinds, titles, locations, results, plans and MCP server mapping", () => {
    expect(toolKind("grep")).toBe("search");
    expect(toolKind("mystery")).toBe("other");
    expect(toolTitle("bash", { command: "npm   test\n --watch" })).toBe("Run `npm test --watch`");
    expect(toolLocations("read", { file_path: "./src/../a.ts", offset: 0 }, "/repo")).toEqual([
      { path: "/repo/a.ts", line: 1 },
    ]);
    expect(toolLocations("edit", { path: "/abs/f.ts", line: 3 }, "/repo")).toEqual([
      { path: "/abs/f.ts", line: 3 },
    ]);
    expect(toolResultContent({ kind: "error", message: "nope" }, "/repo").status).toBe("failed");
    expect(
      JSON.stringify(toolResultContent({ kind: "text", text: "x".repeat(50_000) }, "/repo").content)
        .length,
    ).toBeLessThan(45_000);
    expect(
      planEntries({
        todos: [
          { id: "1", text: "a", status: "in_progress" },
          { id: "2", text: "b", status: "pending" },
        ],
      }),
    ).toEqual([
      { content: "a", status: "in_progress", priority: "medium" },
      { content: "b", status: "pending", priority: "medium" },
    ]);
    const { configs, skipped } = mcpConfigsFromAcp([
      { name: "t3", command: "t3", args: ["mcp"], env: [{ name: "K", value: "v" }] },
      { type: "sse", name: "s", url: "http://x/sse", headers: [] },
      { type: "http", name: "h", url: "http://x/mcp", headers: [] },
    ]);
    expect(configs).toEqual([
      { name: "t3", transport: "stdio", command: "t3", args: ["mcp"], env: { K: "v" } },
      { name: "s", transport: "sse", url: "http://x/sse" },
    ]);
    expect(skipped).toEqual(["h (http)"]);
    // session servers: client wins on a name clash, everything runs in the session cwd
    const merged = sessionMcpConfigs(
      "/sess",
      [{ name: "a", transport: "stdio", command: "client-a" }],
      [
        { name: "a", transport: "stdio", command: "workspace-a" },
        { name: "b", transport: "stdio", command: "workspace-b" },
      ],
    );
    expect(merged).toEqual([
      { name: "b", transport: "stdio", command: "workspace-b", cwd: "/sess" },
      { name: "a", transport: "stdio", command: "client-a", cwd: "/sess" },
    ]);
  });
});
