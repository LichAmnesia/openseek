import { describe, expect, test } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpAdapter, acpPaths, acpRefusal, acpUsage, pickOption } from "../src/agent/native/acp.ts";
import { claudeAdapter, claudeArgs, claudeUsage, hookCommand } from "../src/agent/native/claude.ts";
import { codexAdapter, codexSandbox } from "../src/agent/native/codex.ts";
import { nativePolicyProblem } from "../src/agent/native/index.ts";
import { killNativeAgent, settleNativeAgent } from "../src/agent/native/kill.ts";
import {
  alive,
  killTree,
  procStart,
  psRunner,
  psTable,
  realSpawnAgent,
} from "../src/agent/native/proc.ts";
import { acpAgents, parseNativeModel } from "../src/agent/native/spec.ts";
import type { NativeUsage, TurnInput, TurnSink } from "../src/agent/native/types.ts";
import { AgentStore } from "../src/agent/store.ts";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { FakeProc, fakeSpawn } from "./agent-native-fakes.ts";

function recSink() {
  const r = {
    text: [] as string[],
    tools: [] as string[],
    calls: [] as (NativeUsage & { model?: string })[],
    events: [] as { kind: string; data: Record<string, unknown> }[],
    sessions: [] as string[],
  };
  const sink: TurnSink = {
    text: (c) => r.text.push(c),
    toolStart: (id, name) => r.tools.push(`start:${id}:${name}`),
    toolEnd: (id, failed) => r.tools.push(`end:${id}:${failed}`),
    toolOutput: (id, chunk) => r.tools.push(`out:${id}:${chunk}`),
    modelCall: (u) => r.calls.push(u),
    event: (kind, data) => r.events.push({ kind, data }),
    session: (id) => r.sessions.push(id),
  };
  return { r, sink };
}

const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  text: "do it",
  session: null,
  cwd: "/w",
  policy: {},
  env: { OPENSEEK_ACP_AGENTS: "/nonexistent.json" },
  ...over,
});

describe("spec + policy", () => {
  test("parseNativeModel: defaults, acp agents, aliases and errors", () => {
    expect(parseNativeModel("claude", "")).toEqual({
      provider: "claude",
      agent: "claude",
      model: "claude-opus-5-5",
    });
    expect(parseNativeModel("codex", undefined)).toEqual({
      provider: "codex",
      agent: "codex",
      model: null,
    });
    const env = { OPENSEEK_ACP_AGENTS: "/nonexistent.json" };
    expect(parseNativeModel("acp", "grok", env)).toEqual({
      provider: "acp",
      agent: "grok",
      model: null,
    });
    expect(parseNativeModel("acp", "antigravity/gemini-4-argon-high", env)).toEqual({
      provider: "acp",
      agent: "agy",
      model: "gemini-4-argon-high",
    });
    expect(parseNativeModel("acp", "agy", env).model).toBe("gemini-3.8-flash-high");
    expect(() => parseNativeModel("acp", "", env)).toThrow(/acp model must be/);
    expect(() => parseNativeModel("claude", "bad model;rm")).toThrow(/unexpected characters/);
  });

  test("retired provider t3 maps onto the native agents (old pipelines keep loading)", () => {
    const env = { OPENSEEK_ACP_AGENTS: "/nonexistent.json" };
    expect(parseNativeModel("t3", "claude/claude-opus-5-5", env)).toEqual({
      provider: "claude",
      agent: "claude",
      model: "claude-opus-5-5",
    });
    expect(parseNativeModel("t3", "codex", env)).toEqual({
      provider: "codex",
      agent: "codex",
      model: null,
    });
    expect(parseNativeModel("t3", "grok/grok-build", env)).toEqual({
      provider: "acp",
      agent: "grok",
      model: null,
    });
    expect(() => parseNativeModel("t3", "agy", env)).toThrow(/codex\|claude\|grok/);
    const base = { name: "p", cwd: "/tmp", provider: "vllm", model: "qwen", jobs: [{ id: "a" }] };
    expect(() =>
      validatePipeline(
        {
          ...base,
          stages: [
            { id: "r", prompt: "x", provider: "t3", model: "claude/claude-opus-5-5", review: {} },
          ],
        } as never,
        "/tmp",
      ),
    ).not.toThrow();
    // judged as the agent it runs on: codex cannot take deny globs
    expect(() =>
      validatePipeline(
        {
          ...base,
          policy: { denyCommands: ["curl *"] },
          stages: [{ id: "r", prompt: "x", provider: "t3", model: "codex" }],
        } as never,
        "/tmp",
      ),
    ).toThrow(/denyCommands/);
  });

  test("nativePolicyProblem refuses what cannot be enforced", () => {
    // claude (Bash hook) and acp (execute permission) run OpenSeek's command policy; codex cannot.
    expect(
      nativePolicyProblem("claude", { denyCommands: ["docker *"], enableRules: ["git-push"] }),
    ).toBeNull();
    expect(nativePolicyProblem("acp", { denyCommands: ["docker *"] })).toContain("denyCommands");
    expect(nativePolicyProblem("acp", { enableRules: ["no-delete"] })).toBeNull();
    expect(nativePolicyProblem("codex", { denyCommands: ["docker *"] })).toContain("denyCommands");
    expect(nativePolicyProblem("codex", { enableRules: ["git-push"] })).toContain("git-push");
    expect(nativePolicyProblem("codex", { enableRules: ["no-delete"] })).toBeNull();
    expect(
      nativePolicyProblem("claude", { enableRules: ["no-delete"], sandbox: "require" }),
    ).toBeNull();
    expect(nativePolicyProblem("acp", { sandbox: "require" })).toContain("cannot be guaranteed");
  });

  test("validatePipeline accepts native stages and rejects unenforceable ones", () => {
    const base = { name: "p", cwd: "/tmp", provider: "vllm", model: "qwen", jobs: [{ id: "a" }] };
    expect(() =>
      validatePipeline(
        {
          ...base,
          stages: [
            { id: "impl", prompt: "x" },
            {
              id: "rev",
              prompt: "review",
              provider: "claude",
              model: "claude-opus-5-5",
              review: { maxRounds: 1 },
            },
          ],
        } as never,
        "/tmp",
      ),
    ).not.toThrow();
    expect(() =>
      validatePipeline(
        {
          ...base,
          stages: [
            {
              id: "s",
              prompt: "x",
              provider: "acp",
              model: "grok",
              policy: { sandbox: "require" },
            },
          ],
        } as never,
        "/tmp",
      ),
    ).toThrow(/cannot be guaranteed/);
    expect(() =>
      validatePipeline(
        { ...base, stages: [{ id: "s", prompt: "x", provider: "acp", model: "zzz" }] } as never,
        "/tmp",
      ),
    ).toThrow(/acp model must be/);
    expect(() =>
      validatePipeline(
        { ...base, provider: "claude", stages: [{ id: "s", prompt: "x" }] } as never,
        "/tmp",
      ),
    ).toThrow(/pipeline provider claude is not supported/);
  });
});

describe("claude adapter", () => {
  test("args: no bypass, nothing prompts, sandboxed Bash, read-only loses edit tools, resume vs new session", () => {
    const spec = { provider: "claude" as const, agent: "claude", model: "claude-opus-5-5" };
    const a = claudeArgs(spec, { session: null, policy: {} }, "uuid-1");
    expect(a).toContain("--session-id");
    expect(a).not.toContain("--dangerously-skip-permissions");
    expect(a.join(" ")).toContain("--permission-mode acceptEdits --permission-prompts none");
    expect(a.join(" ")).toContain('"sandbox":{"enabled":true');
    const ro = claudeArgs(spec, { session: "s9", policy: { writePaths: [] } }, null);
    expect(ro).toContain("--resume");
    expect(ro).toContain("Write");
    expect(claudeArgs(spec, { session: null, policy: { sandbox: "off" } }, "u")).toContain(
      "--allowedTools",
    );
  });

  test("usage: input counts cache reads and writes", () => {
    expect(
      claudeUsage({
        input_tokens: 10,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 90,
        output_tokens: 5,
      }),
    ).toEqual({
      input: 1000,
      output: 5,
      reasoning: null,
      cacheRead: 900,
      cacheWrite: 90,
    });
  });

  test("stream-json: text, tools, one model call per API message, final reply from result", async () => {
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, prompt) => {
          expect(prompt).toBe("do it");
          p.emit({
            type: "system",
            subtype: "init",
            session_id: "sid-from-cli",
            model: "claude-opus-5-5",
          });
          p.emit({
            type: "assistant",
            message: {
              id: "m1",
              content: [{ type: "text", text: "Looking." }],
              usage: { input_tokens: 100, output_tokens: 3 },
            },
          });
          p.emit({
            type: "assistant",
            message: {
              id: "m1",
              content: [{ type: "tool_use", id: "tu1", name: "Bash" }],
              usage: { input_tokens: 100, output_tokens: 20 },
            },
          });
          p.emit({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: false }] },
          });
          p.emit({
            type: "assistant",
            message: {
              id: "m2",
              content: [{ type: "text", text: "Final." }],
              usage: { input_tokens: 150, output_tokens: 9 },
            },
          });
          p.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "Final.",
            permission_denials: [{ tool_name: "WebFetch" }],
          });
          p.exit(0);
        }, false),
    );
    const { r, sink } = recSink();
    const t = claudeAdapter(
      { provider: "claude", agent: "claude", model: "claude-opus-5-5" },
      spawn,
    ).start(input(), sink);
    const res = await t.done;
    expect(res).toEqual({ status: "completed", reply: "Final.", model: "claude-opus-5-5" });
    expect(r.tools).toEqual(["start:tu1:Bash", "end:tu1:false"]);
    expect(r.calls.map((c) => c.output)).toEqual([20, 9]);
    // recorded only once the CLI reports it, so a start that dies earlier leaves nothing to resume
    expect(r.sessions).toEqual(["sid-from-cli"]);
    expect(spawn.procs[0]?.killed).toBe(true); // leftover background shells are cleaned up
    expect(r.sessions).toContain("sid-from-cli");
    expect(r.events.find((e) => e.kind === "permission-denied")?.data.tools).toEqual(["WebFetch"]);
    expect(r.events.find((e) => e.kind === "native-proc")).toBeTruthy();
  });

  test("stream events: per-call usage from message_start/message_delta, first token from the first delta", async () => {
    const se = (event: unknown) => ({ type: "stream_event", event });
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p) => {
          p.emit(
            se({
              type: "message_start",
              message: {
                id: "m1",
                usage: { input_tokens: 4, cache_read_input_tokens: 96, output_tokens: 1 },
              },
            }),
          );
          p.emit(se({ type: "content_block_delta", delta: { text: "x" } }));
          p.emit({
            type: "assistant",
            message: {
              id: "m1",
              content: [{ type: "text", text: "Done." }],
              usage: { input_tokens: 4, output_tokens: 2 },
            },
          });
          p.emit(se({ type: "message_delta", usage: { output_tokens: 114 } }));
          p.emit(se({ type: "message_stop" }));
          p.emit({ type: "result", subtype: "success", is_error: false, result: "Done." });
          p.exit(0);
        }, false),
    );
    const { r, sink } = recSink();
    await claudeAdapter({ provider: "claude", agent: "claude", model: null }, spawn).start(
      input(),
      sink,
    ).done;
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]).toMatchObject({ input: 100, output: 114, cacheRead: 96 });
    expect((r.calls[0] as { firstOutputAt?: number }).firstOutputAt).toBeGreaterThan(0);
  });

  test("an error result or an exit without a result fails the turn", async () => {
    const bad = fakeSpawn(
      () =>
        new FakeProc((p) => {
          p.emit({
            type: "result",
            subtype: "success",
            is_error: true,
            result: "Claude AI usage limit reached",
          });
          p.exit(1);
        }, false),
    );
    const r1 = await claudeAdapter({ provider: "claude", agent: "claude", model: null }, bad).start(
      input(),
      recSink().sink,
    ).done;
    expect(r1.status).toBe("failed");
    expect(r1.error).toContain("usage limit");
    const none = fakeSpawn(() => new FakeProc((p) => p.exit(2), false));
    const r2 = await claudeAdapter(
      { provider: "claude", agent: "claude", model: null },
      none,
    ).start(input(), recSink().sink).done;
    expect(r2.error).toContain("without a result");
  });
});

/** A scripted codex app-server. */
function codexServer(opts: { approval?: boolean; fail?: boolean } = {}) {
  const seen: { method: string; params: Record<string, unknown> }[] = [];
  const spawn = fakeSpawn(
    () =>
      new FakeProc((p, line) => {
        const m = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
        };
        if (!m.method) return; // our answer to a server request
        seen.push({ method: m.method, params: m.params ?? {} });
        if (m.method === "initialize") p.emit({ id: m.id, result: { userAgent: "x" } });
        if (m.method === "thread/start" || m.method === "thread/resume")
          p.emit({ id: m.id, result: { thread: { id: "th1" }, model: "gpt-6-astra" } });
        if (m.method === "turn/interrupt") p.emit({ id: m.id, result: {} });
        if (m.method === "turn/start") {
          p.emit({ id: m.id, result: { turn: { id: "tu1" } } });
          if (opts.approval)
            p.emit({
              id: 99,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "th1" },
            });
          p.emit({
            method: "item/started",
            params: { threadId: "th1", item: { type: "commandExecution", id: "c1" } },
          });
          p.emit({
            method: "item/commandExecution/outputDelta",
            params: { threadId: "th1", turnId: "tu1", itemId: "c1", delta: "hi\n" },
          });
          p.emit({
            method: "item/completed",
            params: {
              threadId: "th1",
              item: { type: "commandExecution", id: "c1", status: "completed", exitCode: 1 },
            },
          });
          p.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "th1",
              turnId: "tu1",
              tokenUsage: {
                last: {
                  inputTokens: 900,
                  cachedInputTokens: 600,
                  outputTokens: 50,
                  reasoningOutputTokens: 20,
                  cacheWriteInputTokens: 0,
                },
              },
            },
          });
          p.emit({
            method: "item/completed",
            params: {
              threadId: "th1",
              item: { type: "agentMessage", id: "a1", text: "the reply" },
            },
          });
          p.emit({
            method: "turn/completed",
            params: {
              threadId: "th1",
              turn: {
                id: "tu1",
                status: opts.fail ? "failed" : "completed",
                error: opts.fail ? { message: "usage limit reached" } : null,
              },
            },
          });
        }
      }),
  );
  return { spawn, seen };
}

describe("codex adapter", () => {
  test("sandbox mode from the policy", () => {
    expect(codexSandbox({ policy: {} })).toBe("workspace-write");
    expect(codexSandbox({ policy: { writePaths: [] } })).toBe("read-only");
    expect(codexSandbox({ policy: { sandbox: "off" } })).toBe("danger-full-access");
  });

  test("a turn: thread/start with approvals never + sandbox, tools, usage, reply, own app-server killed", async () => {
    const { spawn, seen } = codexServer({ approval: true });
    const { r, sink } = recSink();
    const res = await codexAdapter({ provider: "codex", agent: "codex", model: null }, spawn).start(
      input({ policy: { writePaths: [] } }),
      sink,
    ).done;
    expect(res).toEqual({ status: "completed", reply: "the reply", model: "gpt-6-astra" });
    const start = seen.find((s) => s.method === "thread/start")?.params;
    expect(start?.approvalPolicy).toBe("never");
    expect(start?.sandbox).toBe("read-only");
    expect(start?.model).toBeUndefined();
    expect(r.sessions).toEqual(["th1"]);
    expect(r.tools).toEqual(["start:c1:commandExecution", "out:c1:hi\n", "end:c1:true"]);
    expect(r.calls[0]).toMatchObject({ input: 900, cacheRead: 600, output: 50, reasoning: 20 });
    expect(r.events.some((e) => e.kind === "permission-denied")).toBe(true);
    expect(spawn.procs[0]?.killed).toBe(true);
    expect(spawn.procs[0]?.lines.join("\n")).toContain('"decision":"decline"');
  });

  test("a follow-up resumes the thread; a failed turn carries its error", async () => {
    const { spawn, seen } = codexServer({ fail: true });
    const res = await codexAdapter(
      { provider: "codex", agent: "codex", model: "gpt-6.1-sol" },
      spawn,
    ).start(input({ session: "th1" }), recSink().sink).done;
    expect(seen.map((s) => s.method)).toContain("thread/resume");
    expect(seen.find((s) => s.method === "thread/resume")?.params.model).toBe("gpt-6.1-sol");
    expect(res.status).toBe("failed");
    expect(res.error).toContain("usage limit reached");
  });

  test("stop interrupts the turn and kills the app-server", async () => {
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, line) => {
          const m = JSON.parse(line) as { id?: number; method?: string };
          if (m.method === "initialize") p.emit({ id: m.id, result: {} });
          if (m.method === "thread/start") p.emit({ id: m.id, result: { thread: { id: "th1" } } });
          if (m.method === "turn/start") p.emit({ id: m.id, result: { turn: { id: "tu1" } } });
          if (m.method === "turn/interrupt") p.emit({ id: m.id, result: {} });
        }),
    );
    const t = codexAdapter({ provider: "codex", agent: "codex", model: null }, spawn).start(
      input(),
      recSink().sink,
    );
    await Bun.sleep(30);
    expect(await t.stop()).toBe(true);
    expect(spawn.procs[0]?.killed).toBe(true);
    const res = await t.done;
    expect(res.status).toBe("failed");
  });
});

describe("acp adapter", () => {
  test("refusal rules: read-only, outside cwd, outside write scope, no-delete", () => {
    const edit = (path: string, kind = "edit") => ({ kind, locations: [{ path }] });
    expect(acpRefusal(edit("/w/a.ts"), { cwd: "/w", policy: {} })).toBeNull();
    expect(acpRefusal({ kind: "read" }, { cwd: "/w", policy: { writePaths: [] } })).toBeNull();
    expect(acpRefusal(edit("/w/a.ts"), { cwd: "/w", policy: { writePaths: [] } })).toBe(
      "read-only stage",
    );
    expect(acpRefusal(edit("/etc/x"), { cwd: "/w", policy: {} })).toContain(
      "outside the working directory",
    );
    expect(
      acpRefusal(edit("/w/b/c.ts"), { cwd: "/w", policy: { writePaths: ["src/**"] } }),
    ).toContain("outside the write scope");
    expect(
      acpRefusal(edit("/w/src/c.ts"), { cwd: "/w", policy: { writePaths: ["src/**"] } }),
    ).toBeNull();
    expect(
      acpRefusal(edit("/w/a.ts", "delete"), { cwd: "/w", policy: { enableRules: ["no-delete"] } }),
    ).toBe("no-delete rule");
    expect(
      pickOption(
        [
          { optionId: "a", kind: "allow_always" },
          { optionId: "b", kind: "allow_once" },
        ],
        true,
      ),
    ).toBe("b");
    expect(pickOption([{ optionId: "r", kind: "reject_once" }], true)).toBeNull();
  });

  function acpServer(opts: { resume?: boolean } = {}) {
    const seen: { method: string; params: Record<string, unknown> }[] = [];
    const answers: unknown[] = [];
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, line) => {
          const m = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
          };
          if (!m.method) {
            answers.push(m.result);
            return;
          }
          seen.push({ method: m.method, params: m.params ?? {} });
          if (m.method === "initialize")
            p.emit({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: opts.resume ? { resume: {} } : {},
                },
              },
            });
          if (m.method === "session/new")
            p.emit({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S1" } });
          if (m.method === "session/resume" || m.method === "session/set_model")
            p.emit({ jsonrpc: "2.0", id: m.id, result: {} });
          if (m.method === "session/prompt") {
            const up = (update: unknown) =>
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: { sessionId: "S1", update },
              });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
            up({
              sessionUpdate: "tool_call",
              toolCallId: "k1",
              kind: "edit",
              title: "Edit /etc/passwd",
              status: "pending",
            });
            p.emit({
              jsonrpc: "2.0",
              id: 7,
              method: "session/request_permission",
              params: {
                sessionId: "S1",
                toolCall: { toolCallId: "k1", kind: "edit", locations: [{ path: "/etc/passwd" }] },
                options: [
                  { optionId: "ok", kind: "allow_once" },
                  { optionId: "no", kind: "reject_once" },
                ],
              },
            });
            up({ sessionUpdate: "tool_call_update", toolCallId: "k1", status: "failed" });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
            setTimeout(
              () =>
                p.emit({
                  jsonrpc: "2.0",
                  id: m.id,
                  result: {
                    stopReason: "end_turn",
                    usage: { inputTokens: 70, outputTokens: 7, cachedReadTokens: 5 },
                  },
                }),
              10,
            );
          }
        }),
    );
    return { spawn, seen, answers };
  }

  test("a turn: new session, model set, chunks joined, edit outside cwd rejected, usage from the prompt result", async () => {
    const { spawn, seen, answers } = acpServer();
    const { r, sink } = recSink();
    const res = await acpAdapter(
      { provider: "acp", agent: "agy", model: "gemini-4-argon-high" },
      spawn,
    ).start(input(), sink).done;
    expect(spawn.cmds[0]).toEqual(["agy", "acp", "--disable-telemetry"]);
    expect(res).toEqual({ status: "completed", reply: "Hello", model: "gemini-4-argon-high" });
    expect(seen.find((s) => s.method === "session/set_model")?.params.modelId).toBe(
      "gemini-4-argon-high",
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "no" } }]);
    expect(r.events.find((e) => e.kind === "permission-denied")?.data.why).toContain(
      "outside the working directory",
    );
    expect(r.tools).toEqual(["start:k1:edit", "end:k1:true"]);
    expect(r.calls[0]).toMatchObject({ input: 70, output: 7, cacheRead: 5 });
    expect(r.sessions).toEqual(["S1"]);
    expect(spawn.procs[0]?.killed).toBe(true);
  });

  test("usage and model from the agent's own _meta (grok) when PromptResponse.usage is absent", () => {
    expect(
      acpUsage({
        inputTokens: 77262,
        outputTokens: 128,
        cachedReadTokens: 40320,
        cacheCreationTokens: 0,
        reasoningTokens: 57,
      }),
    ).toEqual({
      input: 77262,
      output: 128,
      reasoning: 57,
      cacheRead: 40320,
      cacheWrite: 0,
    });
    expect(acpUsage({ modelId: "x" })).toBeNull();
  });

  test("a follow-up resumes the session when the agent can", async () => {
    const { spawn, seen } = acpServer({ resume: true });
    await acpAdapter({ provider: "acp", agent: "grok", model: null }, spawn).start(
      input({ session: "S1" }),
      recSink().sink,
    ).done;
    expect(spawn.cmds[0]).toEqual(["grok", "--permission-mode", "default", "agent", "stdio"]);
    expect(seen.map((s) => s.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
  });
});

describe("process tree", () => {
  test("killTree stops a shell and the children it started", async () => {
    const proc = Bun.spawn(["sh", "-c", "sleep 120 & sleep 120 & wait"], { stdout: "ignore" });
    await Bun.sleep(200);
    const out = Bun.spawnSync(["pgrep", "-P", String(proc.pid)])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
    expect(out.length).toBe(2);
    expect(await killTree(proc.pid, 1000)).toBe(true);
    for (const pid of [proc.pid, ...out]) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      // a zombie child of this test process may linger until reaped; it no longer runs
      if (alive && pid !== proc.pid) throw new Error(`child ${pid} still alive`);
    }
  });
});

describe("critic round 1 regressions", () => {
  const claudeSpec = { provider: "claude" as const, agent: "claude", model: "claude-opus-5-5" };

  test("claude args: strict sandbox and a Bash hook that calls back into openseek", () => {
    const a = claudeArgs(
      claudeSpec,
      { session: null, policy: {}, self: { argv: ["/b/bun", "/o/index.js"], cwd: "/o" } },
      "u",
    );
    const settings = JSON.parse(a[a.indexOf("--settings") + 1] ?? "{}");
    expect(settings.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    });
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash");
    const hook = settings.hooks.PreToolUse[0].hooks[0].command as string;
    expect(hook).toStartWith("sh -c ");
    expect(hook).toEndWith("/o /b/bun /o/index.js agent __cmdcheck");
    const off = claudeArgs(claudeSpec, { session: null, policy: { sandbox: "off" } }, "u");
    expect(off).not.toContain("--settings");
    expect(off).toContain("--allowedTools");
  });

  test("claude: a start that dies before system/init records no session; survivors are reported", async () => {
    const spawn = fakeSpawn(() => {
      const p = new FakeProc((pp) => pp.exit(1), false);
      p.killOk = false;
      return p;
    });
    const { r, sink } = recSink();
    const res = await claudeAdapter(claudeSpec, spawn).start(input(), sink).done;
    expect(r.sessions).toEqual([]);
    expect(res.status).toBe("failed");
    expect(res.survivors).toBe(true);
  });

  test("acp: execute goes through the command policy; path-less and out-of-cwd writes are refused", () => {
    const pol = { cwd: "/w", policy: { enableRules: ["no-delete"] } };
    expect(acpRefusal({ kind: "execute", rawInput: { command: "rm a.txt" } }, pol)).toContain(
      "no-delete",
    );
    expect(
      acpRefusal({ kind: "execute", rawInput: { command: "git push" } }, { cwd: "/w", policy: {} }),
    ).toContain("git-push");
    expect(acpRefusal({ kind: "execute", rawInput: { command: ["ls", "-la"] } }, pol)).toBeNull();
    expect(acpRefusal({ kind: "execute", title: "run something" }, pol)).toContain("cannot check");
    expect(
      acpRefusal({ kind: "execute", title: "run something" }, { cwd: "/w", policy: {} }),
    ).toBeNull();
    expect(acpRefusal({ kind: "edit" }, { cwd: "/w", policy: {} })).toBe("write without a path");
    expect(
      acpRefusal(
        { kind: "other", locations: [{ path: "/etc/passwd" }] },
        { cwd: "/w", policy: {} },
      ),
    ).toContain("outside");
    expect(
      acpRefusal({ kind: "read", locations: [{ path: "/etc/hosts" }] }, { cwd: "/w", policy: {} }),
    ).toBeNull();
  });

  test("pipeline validation uses the merged runtime policy (unions), not a shallow spread", () => {
    const base = { name: "p", cwd: "/tmp", provider: "vllm", model: "qwen", jobs: [{ id: "a" }] };
    const stage = (provider: string) => ({
      id: "s",
      prompt: "x",
      provider,
      policy: { enableRules: ["no-delete"], denyCommands: [] },
    });
    expect(() =>
      validatePipeline(
        { ...base, policy: { denyCommands: ["curl *"] }, stages: [stage("codex")] } as never,
        "/tmp",
      ),
    ).toThrow(/denyCommands/);
    expect(() =>
      validatePipeline(
        { ...base, policy: { denyCommands: ["curl *"] }, stages: [stage("claude")] } as never,
        "/tmp",
      ),
    ).not.toThrow();
  });

  test("the hook is fail-closed: a check that crashes refuses, exit 0 allows, exit 2 refuses", () => {
    const run = (argv: string[]) =>
      Bun.spawnSync(["sh", "-c", hookCommand({ argv, cwd: "/" })]).exitCode;
    expect(run(["sh", "-c", "exit 0", "x"])).toBe(0);
    expect(run(["sh", "-c", "exit 2", "x"])).toBe(2);
    expect(run(["sh", "-c", "exit 1", "x"])).toBe(2);
    expect(run(["/nonexistent/bin"])).toBe(2);
    expect(
      Bun.spawnSync(["sh", "-c", hookCommand({ argv: ["true"], cwd: "/nonexistent-dir" })])
        .exitCode,
    ).toBe(2);
  });

  test("jsonrpc: an error with no id fails the requests in flight instead of hanging", async () => {
    const p = new FakeProc((pp, line) => {
      if (JSON.parse(line).method === "session/prompt")
        pp.emit({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    });
    const { RpcClient } = await import("../src/agent/native/jsonrpc.ts");
    const c = new RpcClient(p, true);
    await expect(c.request("session/prompt", {})).rejects.toThrow(/parse error/);
  });
});

describe("killNativeAgent", () => {
  function group() {
    const c = spawnChild("sh", ["-c", "sleep 120 & sleep 120 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    c.unref();
    return c.pid as number;
  }

  test("kills the current worker's agent group, verified; leaves a pid whose start time differs alone", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
    store.updateRun(run.id, { pid: 777001 });
    const ours = group();
    const other = group();
    await Bun.sleep(200);
    store.appendEvent(run.id, "native-proc", { pid: ours, worker: 777001, start: procStart(ours) });
    store.appendEvent(run.id, "native-proc", {
      pid: other,
      worker: 777001,
      start: "Mon Jan  1 00:00:00 2001",
    }); // reused pid
    store.appendEvent(run.id, "native-proc", { pid: other, worker: 123, start: procStart(other) }); // an earlier worker
    expect(killNativeAgent(store, { id: run.id, pid: 777001 })).toBe(true);
    expect(alive(ours)).toBe(false);
    expect(alive(other)).toBe(true);
    process.kill(-other, "SIGKILL");
  });
});

describe("critic round 2 regressions", () => {
  test("killNativeAgent: an event without a start time is never acted on and is not reported clean", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
    store.updateRun(run.id, { pid: 777002 });
    const c = spawnChild("sleep", ["120"], { detached: true, stdio: "ignore" });
    c.unref();
    await Bun.sleep(100);
    store.appendEvent(run.id, "native-proc", { pid: c.pid, worker: 777002, start: null });
    expect(killNativeAgent(store, { id: run.id, pid: 777002 })).toBe(false);
    expect(alive(c.pid as number)).toBe(true);
    process.kill(c.pid as number, "SIGKILL");
  });

  test("killNativeAgent: after the leader died, its group members are still found and killed", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
    store.updateRun(run.id, { pid: 777003 });
    const c = spawnChild("sh", ["-c", "sleep 120 & sleep 0.3"], {
      detached: true,
      stdio: "ignore",
    });
    c.unref();
    await Bun.sleep(80);
    const start = procStart(c.pid as number);
    await Bun.sleep(600); // leader exits, sleep 120 is re-parented but keeps the group
    const left = Bun.spawnSync(["pgrep", "-g", String(c.pid)])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
    expect(left.length).toBe(1);
    store.appendEvent(run.id, "native-proc", { pid: c.pid, worker: 777003, start });
    expect(killNativeAgent(store, { id: run.id, pid: 777003 })).toBe(true);
    expect(alive(left[0] as number)).toBe(false);
  });

  test("realSpawnAgent: a child that left the group (setsid) is still killed after the agent exited", async () => {
    const p = realSpawnAgent(
      ["sh", "-c", "python3 -c 'import os,time; os.setsid(); time.sleep(120)' & sleep 2.5"],
      {
        cwd: "/tmp",
      },
    );
    await Bun.sleep(1500);
    const kids = Bun.spawnSync(["pgrep", "-P", String(p.pid)])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
    const py = kids.find((k) =>
      Bun.spawnSync(["ps", "-o", "command=", "-p", String(k)])
        .stdout.toString()
        .includes("setsid"),
    );
    expect(py).toBeDefined();
    await p.exited; // the leader is gone; python was re-parented into its own session
    expect(alive(py as number)).toBe(true);
    expect(await p.kill()).toBe(true);
    expect(alive(py as number)).toBe(false);
  }, 15_000);

  test("settleNativeAgent holds the run when the agent cannot be vouched for", () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "codex" });
    store.updateRun(run.id, { pid: 777004 });
    store.appendEvent(run.id, "native-proc", { pid: 999999, worker: 777004, start: null });
    expect(settleNativeAgent(store, { id: run.id, pid: 777004 }, "cancelled")).toBe(false);
    const row = store.getRun(run.id);
    expect(row?.status).toBe("completed");
    expect(JSON.parse(row?.result_json ?? "{}").status).toBe("blocked");
  });

  test("codex: a turn/start that fails records no session (the task never reached the thread)", async () => {
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, line) => {
          const m = JSON.parse(line) as { id?: number; method?: string };
          if (m.method === "initialize") p.emit({ id: m.id, result: {} });
          if (m.method === "thread/start") p.emit({ id: m.id, result: { thread: { id: "th1" } } });
          if (m.method === "turn/start")
            p.emit({ id: m.id, error: { code: -32000, message: "You've hit your usage limit." } });
        }),
    );
    const { r, sink } = recSink();
    await expect(
      codexAdapter({ provider: "codex", agent: "codex", model: null }, spawn).start(input(), sink)
        .done,
    ).rejects.toThrow(/usage limit/);
    expect(r.sessions).toEqual([]);
  });

  test("acp: a rejected model records no session; a resumed session is switched back to the asking mode", async () => {
    const seen: string[] = [];
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, line) => {
          const m = JSON.parse(line) as { id?: number; method?: string };
          if (!m.method) return;
          seen.push(m.method);
          const ok = (result: unknown) => p.emit({ jsonrpc: "2.0", id: m.id, result });
          if (m.method === "initialize")
            ok({ agentCapabilities: { sessionCapabilities: { resume: {} } } });
          if (m.method === "session/new") ok({ sessionId: "S1" });
          if (m.method === "session/resume")
            ok({
              modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }] },
            });
          if (m.method === "session/set_mode") ok({});
          if (m.method === "session/set_model")
            p.emit({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "unknown model" } });
          if (m.method === "session/prompt") ok({ stopReason: "end_turn" });
        }),
    );
    const a = recSink();
    await expect(
      acpAdapter({ provider: "acp", agent: "agy", model: "nope" }, spawn).start(input(), a.sink)
        .done,
    ).rejects.toThrow(/did not accept the model/);
    expect(a.r.sessions).toEqual([]);
    seen.length = 0;
    await acpAdapter({ provider: "acp", agent: "agy", model: null }, spawn).start(
      input({ session: "S1" }),
      recSink().sink,
    ).done;
    expect(seen).toEqual(["initialize", "session/resume", "session/set_mode", "session/prompt"]);
  });

  test("acp: write paths are also read from rawInput (grok); a refusal that ends the turn is a hold", async () => {
    const cwdPol = { cwd: "/w", policy: {} };
    expect(acpPaths({ kind: "edit", rawInput: { path: "/w/a.ts", content: "/etc/x" } })).toEqual([
      "/w/a.ts",
    ]);
    expect(acpRefusal({ kind: "edit", rawInput: { file_path: "/w/a.ts" } }, cwdPol)).toBeNull();
    expect(acpRefusal({ kind: "edit", rawInput: { file_path: "/etc/a" } }, cwdPol)).toContain(
      "outside",
    );
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p, line) => {
          const m = JSON.parse(line) as { id?: number; method?: string };
          if (!m.method) return;
          const ok = (result: unknown) => p.emit({ jsonrpc: "2.0", id: m.id, result });
          if (m.method === "initialize") ok({ agentCapabilities: {} });
          if (m.method === "session/new") ok({ sessionId: "S1" });
          if (m.method === "session/prompt") {
            p.emit({
              jsonrpc: "2.0",
              id: 50,
              method: "session/request_permission",
              params: {
                toolCall: { kind: "edit", rawInput: { path: "/etc/passwd" } },
                options: [
                  { optionId: "y", kind: "allow_once" },
                  { optionId: "n", kind: "reject_once" },
                ],
              },
            });
            setTimeout(() => ok({ stopReason: "cancelled" }), 10);
          }
        }),
    );
    const res = await acpAdapter({ provider: "acp", agent: "grok", model: null }, spawn).start(
      input(),
      recSink().sink,
    ).done;
    expect(res.status).toBe("needs-input");
    expect(res.error).toContain("outside the working directory");
  });

  test("acp-agents.json: a user agent's sandbox is kept and validated", () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-agents-"));
    const file = join(dir, "a.json");
    writeFileSync(
      file,
      JSON.stringify({
        mine: {
          command: ["mine", "acp"],
          sandbox: { env: "MINE_SB", write: "ws", readOnly: "ro" },
        },
      }),
    );
    expect(acpAgents({ OPENSEEK_ACP_AGENTS: file }).mine?.sandbox).toEqual({
      env: "MINE_SB",
      write: "ws",
      readOnly: "ro",
    });
    writeFileSync(file, JSON.stringify({ mine: { command: ["mine"], sandbox: { env: "X" } } }));
    expect(() => acpAgents({ OPENSEEK_ACP_AGENTS: file })).toThrow(/sandbox needs/);
  });

  test("claude: Bash calls the policy hook did not log hold the run (hooks disabled or timed out)", async () => {
    const spawn = fakeSpawn(
      () =>
        new FakeProc((p) => {
          p.emit({ type: "system", subtype: "init", session_id: "s" });
          p.emit({
            type: "assistant",
            message: { id: "m1", content: [{ type: "tool_use", id: "b1", name: "Bash" }] },
          });
          p.emit({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: "b1" }] },
          });
          p.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
          p.exit(0);
        }, false),
    );
    const { r, sink } = recSink();
    const res = await claudeAdapter(
      { provider: "claude", agent: "claude", model: null },
      spawn,
    ).start(input({ self: { argv: ["/x/openseek"], cwd: "/" } }), sink).done;
    expect(res.status).toBe("needs-input");
    expect(res.error).toContain("1 of 1 Bash calls ran without");
    expect(r.events.some((e) => e.kind === "native-policy-unchecked")).toBe(true);
    const settings = JSON.parse(
      (spawn.cmds[0] as string[])[(spawn.cmds[0] as string[]).indexOf("--settings") + 1] ?? "{}",
    );
    expect(settings.disableAllHooks).toBe(false);
    expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(60);
  });
});

describe("critic round 3 regressions", () => {
  test("killNativeAgent works whatever the caller's locale (ps lstart is read in C locale)", async () => {
    const prev = process.env.LC_ALL;
    process.env.LC_ALL = "zh_CN.UTF-8";
    try {
      const store = new AgentStore(":memory:");
      const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
      store.updateRun(run.id, { pid: 777010 });
      const c = spawnChild("sleep", ["120"], { detached: true, stdio: "ignore" });
      c.unref();
      await Bun.sleep(100);
      const start = procStart(c.pid as number);
      expect(typeof start).toBe("number");
      store.appendEvent(run.id, "native-proc", { pid: c.pid, worker: 777010, start });
      expect(killNativeAgent(store, { id: run.id, pid: 777010 })).toBe(true);
      expect(alive(c.pid as number)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prev;
    }
  });

  test("a record the worker settled (native-proc-done) is never acted on again", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
    store.updateRun(run.id, { pid: 777011 });
    const c = spawnChild("sh", ["-c", "sleep 120 & sleep 0.2"], {
      detached: true,
      stdio: "ignore",
    });
    c.unref();
    await Bun.sleep(60);
    const start = procStart(c.pid as number);
    await Bun.sleep(500);
    store.appendEvent(run.id, "native-proc", { pid: c.pid, worker: 777011, start });
    store.appendEvent(run.id, "native-proc-done", { pid: c.pid });
    const member = Bun.spawnSync(["pgrep", "-g", String(c.pid)])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number)[0];
    expect(member).toBeDefined();
    expect(killNativeAgent(store, { id: run.id, pid: 777011 })).toBe(true);
    expect(alive(member as number)).toBe(true);
    process.kill(member as number, "SIGKILL");
  });

  test("realSpawnAgent: a background child still in the agent's group is killed after the agent exited", async () => {
    const p = realSpawnAgent(["sh", "-c", "sleep 0.3; sleep 300 & exit 0"], { cwd: "/tmp" });
    await p.exited;
    const member = Bun.spawnSync(["pgrep", "-g", String(p.pid)])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number)[0];
    expect(member).toBeDefined();
    expect(await p.kill()).toBe(true);
    expect(alive(member as number)).toBe(false);
  }, 15_000);

  function hookTurn(log: string) {
    const events = [
      { type: "system", subtype: "init", session_id: "s" },
      {
        type: "assistant",
        message: {
          id: "m1",
          content: [
            { type: "tool_use", id: "b1", name: "Bash" },
            { type: "tool_use", id: "b2", name: "Bash" },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "b1", is_error: true },
            { type: "tool_result", tool_use_id: "b2" },
          ],
        },
      },
    ];
    // The fake CLI runs no hooks: write the log the way __cmdcheck would, at the path the adapter passes.
    const base = fakeSpawn(
      () =>
        new FakeProc((pp) => {
          for (const e of events) pp.emit(e);
          pp.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
          pp.exit(0);
        }, false),
    );
    const spawn = ((
      cmd: string[],
      o: { cwd: string; env?: Record<string, string | undefined> },
    ) => {
      const path = o.env?.OPENSEEK_CMD_LOG;
      if (path) writeFileSync(path, log);
      return base(cmd, o);
    }) as unknown as typeof base;
    return claudeAdapter({ provider: "claude", agent: "claude", model: null }, spawn).start(
      input({ self: { argv: ["/x/openseek"], cwd: "/" } }),
      recSink().sink,
    ).done;
  }

  test("hook check by tool_use_id: every Bash call with a result needs its line, error results included", async () => {
    expect((await hookTurn("b1 deny\nb2 allow\n")).status).toBe("completed");
    // b1 ran and exited non-zero (error result) without being checked: held
    const res = await hookTurn("b2 allow\n");
    expect(res.status).toBe("needs-input");
    expect(res.error).toContain("1 of 2 Bash calls");
  });

  test("only Claude Code's own input-validation errors are exempt from the hook check", async () => {
    const turn = (content: string, isError: boolean) => {
      const base = fakeSpawn(
        () =>
          new FakeProc((pp) => {
            pp.emit({
              type: "assistant",
              message: { id: "m", content: [{ type: "tool_use", id: "b1", name: "Bash" }] },
            });
            pp.emit({
              type: "user",
              message: {
                content: [{ type: "tool_result", tool_use_id: "b1", is_error: isError, content }],
              },
            });
            pp.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
            pp.exit(0);
          }, false),
      );
      return claudeAdapter({ provider: "claude", agent: "claude", model: null }, base).start(
        input({ self: { argv: ["/x/openseek"], cwd: "/" } }),
        recSink().sink,
      ).done;
    };
    expect(
      (
        await turn(
          "<tool_use_error>InputValidationError: command is required</tool_use_error>",
          true,
        )
      ).status,
    ).toBe("completed");
    // output that merely mentions the word (grep of this very file) is not an exemption
    expect((await turn("claude.ts:258: InputValidationError", false)).status).toBe("needs-input");
    expect((await turn("x InputValidationError", true)).status).toBe("needs-input");
  });

  test("process start times do not depend on the caller's time zone; a failing ps fails closed", async () => {
    const c = spawnChild("sleep", ["30"], { detached: true, stdio: "ignore" });
    c.unref();
    await Bun.sleep(100);
    const prev = process.env.TZ;
    const a = procStart(c.pid as number);
    process.env.TZ = "Asia/Shanghai";
    const b = procStart(c.pid as number);
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
    expect(a).toBe(b);
    expect(Math.abs((a as number) - Date.now() / 1000)).toBeLessThan(120);
    process.kill(c.pid as number, "SIGKILL");
    // A failing ps fails closed: the reaper and the worker's own kill report "not clean".
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "x", provider: "claude" });
    store.updateRun(run.id, { pid: 777020 });
    const d = spawnChild("sleep", ["30"], { detached: true, stdio: "ignore" });
    d.unref();
    await Bun.sleep(100);
    store.appendEvent(run.id, "native-proc", {
      pid: d.pid,
      worker: 777020,
      start: procStart(d.pid as number),
    });
    const p = realSpawnAgent(["sleep", "30"], { cwd: "/tmp" });
    await Bun.sleep(100);
    const orig = psRunner.run;
    psRunner.run = () => ({ exitCode: 1, stdout: "", stderr: "ps: unsupported" });
    try {
      expect(() => psTable()).toThrow(/ps failed/);
      expect(killNativeAgent(store, { id: run.id, pid: 777020 })).toBe(false);
      expect(await p.kill()).toBe(false);
    } finally {
      psRunner.run = orig;
    }
    expect(await p.kill()).toBe(true);
    process.kill(d.pid as number, "SIGKILL");
  });
});
