import { describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textChunks, toolCallChunks } from "../../session/src/mock-provider.ts";
import { RunBudget } from "../src/agent/deadline.ts";
import { POLICY_DENY_WINDOW, StuckDetector } from "../src/agent/stuck.ts";
import { AgentStore } from "../src/agent/store.ts";
import { runWorker } from "../src/agent/worker.ts";
import { spawnWorker } from "../src/agent-cli.ts";
import { FakeClock, type Phase, scriptedProvider, stubTool, submit, workerDeps } from "./worker-harness.ts";

const MIN = 60_000;
const tmp = () => mkdtempSync(join(tmpdir(), "worker-limits-"));
const read = () => stubTool("read", () => ({ kind: "text", text: "x" }));
const e503 = () => Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
const events = (store: AgentStore, id: string, kind: string) => store.events(id).filter((e) => e.kind === kind).map((e) => JSON.parse(e.data_json));

/** The tool event reaches the worker just after the tool starts; wait for it so the deadline sees an active tool. */
async function toolVisible(store: AgentStore, id: string): Promise<void> {
  while (!store.getRun(id)?.active_tool) await Bun.sleep(1);
}

describe("F-8: queue time is not charged to the stage timeout", () => {
  test("TTFT of 60 s on every request: 21 min of wall clock fits a 10 min timeout", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    const queued = (chunks: ReturnType<typeof submit>): Phase => ({ chunks, before: () => clock.advance(MIN) });
    const provider = scriptedProvider([...Array.from({ length: 20 }, (_, i) => queued(toolCallChunks("read", {}, `r-${i}`))), queued(submit())]);
    const status = await runWorker(run.id, workerDeps(store, provider, { clock, tools: new Map([["read", read()]]) }));
    expect(store.getRun(run.id)?.error).toBeNull();
    expect(status).toBe("completed");
    const row = store.getRun(run.id);
    expect(row?.model_wait_ms).toBe(21 * MIN);
    const waits = events(store, run.id, "model-wait");
    expect(waits.length).toBe(21);
    expect(waits.at(-1).totalWaitMs).toBe(21 * MIN);
    expect(waits.at(-1).creditedMs).toBe(21 * (MIN - 5_000));
    expect(events(store, run.id, "result")[0].modelWaitMs).toBe(21 * MIN);
  });

  test("a request that never answers ends at the wall-clock cap as a provider error", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    const provider = scriptedProvider([{ chunks: textChunks("late"), before: () => clock.advance(29 * MIN) }, { chunks: submit() }]);
    // First output after 29 min is still inside the cap and must not fail the run.
    expect(await runWorker(run.id, workerDeps(store, provider, { clock }))).toBe("completed");

    const hung = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    const never = scriptedProvider([{ chunks: submit(), before: () => clock.advance(31 * MIN) }]);
    expect(await runWorker(hung.id, workerDeps(store, never, { clock }))).toBe("failed");
    const row = store.getRun(hung.id);
    expect(row?.error).toStartWith("provider:");
    expect(row?.error).toContain("30.0 min wall-clock cap");
    expect(row?.error).toContain("waiting for a first token");
    expect(row?.model_wait_ms).toBeGreaterThanOrEqual(30 * MIN);
  });

  test("a tool that hangs is still a timeout, at the budget and not the cap", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    let hungMin = 0;
    const hang = stubTool("bash", async (_input, ctx) => {
      await toolVisible(store, run.id);
      while (!ctx.abort.aborted && hungMin < 40) {
        clock.advance(MIN);
        hungMin += 1;
      }
      return { kind: "text", text: "# exit 0" };
    });
    const provider = scriptedProvider([{ chunks: toolCallChunks("bash", { command: "ls" }, "b-1") }, { chunks: submit() }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { clock, tools: new Map([["bash", hang]]) }))).toBe("failed");
    const row = store.getRun(run.id);
    expect(row?.error).toStartWith("timeout:");
    expect(row?.error).toContain("tool bash still running");
    expect(hungMin).toBe(10);
    expect(provider.calls()).toBe(1);
  });

  test("the budget still bounds real work after queue time was credited", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    const slow = stubTool("bash", async () => {
      clock.advance(11 * MIN);
      return { kind: "text", text: "# exit 0" };
    });
    const provider = scriptedProvider([{ chunks: toolCallChunks("bash", { command: "ls" }, "b-1"), before: () => clock.advance(5 * MIN) }, { chunks: submit() }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { clock, tools: new Map([["bash", slow]]) }))).toBe("failed");
    expect(store.getRun(run.id)?.error).toStartWith("timeout:");
  });

  test("hitting the cap in a tool, with a budget eaten by queueing, is provider-class", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: 10 * MIN });
    const tool = stubTool("bash", async () => {
      await toolVisible(store, run.id);
      clock.advance(2 * MIN);
      return { kind: "text", text: "# exit 0" };
    });
    const provider = scriptedProvider([{ chunks: toolCallChunks("bash", { command: "ls" }, "b-1"), before: () => clock.advance(29 * MIN) }, { chunks: submit() }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { clock, tools: new Map([["bash", tool]]) }))).toBe("failed");
    const row = store.getRun(run.id);
    expect(row?.error).toStartWith("provider:");
    expect(row?.error).toContain("last active: bash");
  });

  test("retry backoff is not charged to the budget either", async () => {
    const clock = new FakeClock();
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x", timeoutMs: MIN });
    const provider = scriptedProvider([{ error: e503() }, { chunks: submit() }]);
    const status = await runWorker(run.id, workerDeps(store, provider, {
      clock,
      backoffMs: [2 * MIN],
      sleep: async (ms) => clock.advance(ms),
    }));
    expect(status).toBe("completed");
    expect(store.getRun(run.id)?.model_wait_ms).toBe(2 * MIN);
    expect(events(store, run.id, "model-wait")[0].source).toBe("backoff");
  });

  test("RunBudget credits only wait above the baseline", () => {
    const b = new RunBudget(10 * MIN, 0, 5_000);
    b.beginWait(0);
    expect(b.endWait(3_000)).toBe(3_000);
    expect(b.credit(3_000)).toBe(0);
    b.beginWait(3_000);
    expect(b.isWaiting()).toBe(true);
    expect(b.credit(3_000 + 65_000)).toBe(60_000); // an open wait already counts
    expect(b.endWait(3_000 + 65_000)).toBe(65_000);
    expect(b.isWaiting()).toBe(false);
    expect(b.endWait(99_999)).toBeNull();
    expect(b.expiry(10 * MIN + 59_000)).toBeNull();
    expect(b.expiry(10 * MIN + 60_000)).toBe("budget");
    expect(new RunBudget(10 * MIN, 0, 5_000).expiry(30 * MIN)).toBe("cap");
  });
});

describe("F-7: stuck detection", () => {
  test("the same command rule denied 4 times ends the run as stuck", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    let ran = 0;
    const bash = stubTool("bash", () => {
      ran += 1;
      return { kind: "text", text: "# exit 0" };
    });
    const push = (i: number): Phase => ({ chunks: toolCallChunks("bash", { command: `git push origin b${i}` }, `p-${i}`) });
    const provider = scriptedProvider([push(0), push(1), push(2), push(3), { chunks: submit() }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["bash", bash]]) }))).toBe("failed");
    const row = store.getRun(run.id);
    expect(row?.error).toStartWith("stuck: ");
    expect(row?.error).toContain("[git-push]");
    expect(ran).toBe(0);
    expect(provider.calls()).toBe(4);
    const [ev] = events(store, run.id, "stuck");
    expect(ev).toMatchObject({ kind: "policy", key: "git-push", count: 4 });
  });

  test("3 denials followed by a result still complete", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const push = (i: number): Phase => ({ chunks: toolCallChunks("bash", { command: "git push" }, `p-${i}`) });
    const provider = scriptedProvider([push(0), push(1), push(2), { chunks: submit() }]);
    const bash = stubTool("bash", () => ({ kind: "text", text: "# exit 0" }));
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["bash", bash]]) }))).toBe("completed");
    expect(events(store, run.id, "stuck")).toEqual([]);
  });

  test("the same path denied 4 times is stuck; 4 different paths are not", () => {
    const same = new StuckDetector();
    for (let i = 0; i < 4; i++) same.noteDeny(undefined, "path not allowed: /etc/passwd");
    expect(same.verdict?.key).toBe("path-policy");
    const different = new StuckDetector();
    for (let i = 0; i < 4; i++) different.noteDeny(undefined, `path not allowed: /etc/f${i}`);
    expect(different.verdict).toBeNull();
  });

  test("denials spread across a long productive run are not a loop", () => {
    const d = new StuckDetector();
    for (let i = 0; i < 4; i++) {
      d.noteDeny("no-delete", "blocked");
      for (let j = 0; j < POLICY_DENY_WINDOW / 2; j++) d.noteResult("read", { kind: "text", text: "x" });
    }
    expect(d.verdict).toBeNull();
  });

  test("a tool failing 5 times in a row with near-identical text ends the run as stuck", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    let port = 9000;
    const probe = stubTool("probe", () => ({ kind: "error", message: `connect ECONNREFUSED 127.0.0.1:${port++} while loading the preview page` }));
    const provider = scriptedProvider([...Array.from({ length: 5 }, (_, i): Phase => ({ chunks: toolCallChunks("probe", {}, `c-${i}`) })), { chunks: submit() }]);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["probe", probe]]) }))).toBe("failed");
    expect(store.getRun(run.id)?.error).toStartWith("stuck: tool probe failed 5 times");
    expect(provider.calls()).toBe(5);
    expect(events(store, run.id, "stuck")[0]).toMatchObject({ kind: "tool", key: "probe", count: 5 });
  });

  test("a submitted result wins over a stuck verdict from the same step", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: tmp(), prompt: "x" });
    const push = (i: number): Phase => ({ chunks: toolCallChunks("bash", { command: "git push" }, `p-${i}`) });
    const both = [...toolCallChunks("bash", { command: "git push" }, "p-3").filter((c: { type: string }) => c.type !== "finish"), ...submit().filter((c: { type: string }) => c.type !== "stream-start")];
    const provider = scriptedProvider([push(0), push(1), push(2), { chunks: both }]);
    const bash = stubTool("bash", () => ({ kind: "text", text: "# exit 0" }));
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["bash", bash]]) }))).toBe("completed");
  });

  test("different errors, a success, or a file edit break the streak", () => {
    const err = (message: string) => ({ kind: "error", message }) as const;
    const fail = "command timed out after 60000ms running the integration suite";
    const varied = new StuckDetector();
    for (const m of ["alpha beta", "gamma delta", "epsilon zeta", "eta theta", "iota kappa", "lambda mu"]) varied.noteResult("t", err(m));
    expect(varied.verdict).toBeNull();

    const success = new StuckDetector();
    for (let i = 0; i < 4; i++) success.noteResult("t", err(fail));
    success.noteResult("t", { kind: "text", text: "fine" });
    for (let i = 0; i < 4; i++) success.noteResult("t", err(fail));
    expect(success.verdict).toBeNull();

    const edited = new StuckDetector();
    for (let i = 0; i < 4; i++) edited.noteResult("t", err(fail));
    edited.noteResult("edit", { kind: "text", text: "patched" });
    edited.noteResult("t", err(fail));
    expect(edited.verdict).toBeNull();

    const interleaved = new StuckDetector();
    for (let i = 0; i < 5; i++) {
      interleaved.noteResult("t", err(fail));
      interleaved.noteResult("read", { kind: "text", text: "log" });
    }
    expect(interleaved.verdict?.key).toBe("t");
  });

  test("bash: a non-zero exit with output is a failure, a silent one is an answer", () => {
    const failing = new StuckDetector();
    for (let i = 0; i < 5; i++) failing.noteResult("bash", { kind: "text", text: `# exit 1\n## stderr\nchrome: failed to launch, pid ${i}` });
    expect(failing.verdict?.key).toBe("bash");

    const grep = new StuckDetector();
    for (let i = 0; i < 8; i++) grep.noteResult("bash", { kind: "text", text: "# exit 1" });
    expect(grep.verdict).toBeNull();

    const ok = new StuckDetector();
    for (let i = 0; i < 8; i++) ok.noteResult("bash", { kind: "text", text: "# exit 0\n## stdout\nsame output" });
    expect(ok.verdict).toBeNull();
  });
});

describe("per-run env passthrough", () => {
  test("spawnWorker merges env_json into the child env; OPENSEEK_* still win", () => {
    const dir = tmp();
    const dbPath = join(dir, "agent.sqlite");
    const store = new AgentStore(dbPath);
    const run = store.createRun({
      cwd: dir,
      prompt: "x",
      policy: { sandbox: "off" },
      env: { FLEET_CDP_URL: "http://127.0.0.1:9333", OPENSEEK_AGENT_DB: "/nope", HOME: "/run-home" },
    });
    expect(JSON.parse(store.getRun(run.id)?.env_json ?? "")).toMatchObject({ FLEET_CDP_URL: "http://127.0.0.1:9333" });
    let captured: { cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv } | null = null;
    const fake = ((cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      captured = { cmd, args, env: opts.env };
      return { pid: 4242, unref() {} };
    }) as unknown as typeof spawn;
    expect(spawnWorker(store, run.id, dbPath, fake)).toBe(4242);
    const got = captured as unknown as { args: string[]; env: NodeJS.ProcessEnv };
    expect(got.args.slice(-2)).toEqual(["__worker", run.id]);
    expect(got.env.FLEET_CDP_URL).toBe("http://127.0.0.1:9333");
    expect(got.env.HOME).toBe("/run-home"); // over process.env
    expect(got.env.PATH).toBe(process.env.PATH); // process.env still underneath
    expect(got.env.OPENSEEK_AGENT_DB).toBe(dbPath); // not overridable per run
    store.close();
  });

  test("runs created without env store an empty object", () => {
    const store = new AgentStore(":memory:");
    expect(store.createRun({ cwd: "/tmp", prompt: "x" }).env_json).toBe("{}");
  });

  test("stores created before these columns existed are migrated on open", () => {
    const dbPath = join(tmp(), "old.sqlite");
    const old = new AgentStore(dbPath);
    old.db.exec("ALTER TABLE runs DROP COLUMN last_prompt_tokens; ALTER TABLE runs DROP COLUMN model_wait_ms; ALTER TABLE runs DROP COLUMN env_json;");
    old.close();
    const store = new AgentStore(dbPath);
    const row = store.createRun({ cwd: "/tmp", prompt: "x", env: { A: "1" } });
    expect(row.last_prompt_tokens).toBeNull();
    expect(row.model_wait_ms).toBe(0);
    expect(JSON.parse(row.env_json)).toEqual({ A: "1" });
    store.close();
  });
});
