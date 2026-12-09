// Verdicts reach osp: the gate and the reviewer override what the worker said about itself.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore, type RunRow } from "../src/agent/store.ts";
import type { GateResult } from "../src/fleet/gate.ts";
import { FleetLedger, type JobRow } from "../src/fleet/ledger.ts";
import type { PipelineDef, StageDef } from "../src/fleet/pipeline.ts";
import type { SchedulerDeps } from "../src/fleet/scheduler.ts";
import { countPolicyDenies, FleetVerdicts } from "../src/fleet/verification.ts";
import { harness, pipeline } from "./fleet-harness.ts";

type Body = Record<string, unknown>;

function setup(def: Partial<PipelineDef>, targetFor: (run: RunRow) => { url: string; client: string } | null = () => ({ url: "http://osp", client: "fleet" }), fetchFn?: typeof fetch, over: Partial<SchedulerDeps> = {}) {
  const ledger = new FleetLedger(":memory:");
  const agents = new AgentStore(":memory:");
  const bodies: Body[] = [];
  const capture = (async (_u: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return new Response("{}", { status: 202 });
  }) as unknown as typeof fetch;
  const verdicts = new FleetVerdicts(ledger, agents, targetFor, fetchFn ?? capture);
  const h = harness(pipeline({ jobs: [{ id: "a" }], ...def }), ledger, agents, { verdicts, ...over });
  const settle = async () => {
    await h.tick();
    await verdicts.flush();
  };
  return { h, bodies, verdicts, settle, last: (run: string) => bodies.filter((b) => b.execution_id === `openseek:${run}`).at(-1) };
}

const gateFail = (code: number | null, timedOut = false): GateResult => ({ ok: false, code, output: "no", timedOut });
const write: StageDef = { id: "write", prompt: "write {{job.id}}", gate: "check" };
const reviewStage: StageDef = { id: "check", prompt: "review", review: {}, repair: "write", provider: "openai", model: "gpt-x" };
const finding = (severity: string) => ({ where: "a", severity, quote: "q", problem: "p", evidence: "e", suggested_fix: "f" });

describe("countPolicyDenies", () => {
  test("no rule is the path policy, a rule is the command policy", () => {
    const agents = new AgentStore(":memory:");
    const run = agents.createRun({ cwd: "/tmp", prompt: "p" });
    agents.appendEvent(run.id, "policy-deny", { tool: "write", message: "path" });
    agents.appendEvent(run.id, "policy-deny", { tool: "write", message: "path 2" });
    agents.appendEvent(run.id, "policy-deny", { tool: "bash", rule: "no-delete", message: "cmd" });
    agents.appendEvent(run.id, "tool-call", { id: "x" });
    expect(countPolicyDenies(agents, run.id)).toEqual({ policy: 3, path: 2, command: 1 });
  });
});

describe("gate verdicts", () => {
  test("a passing gate reports success with exit 0 and the run's denials", async () => {
    const { h, settle, last } = setup({ stages: [write] });
    await settle();
    const run = h.run("a");
    h.agents.appendEvent(run, "policy-deny", { tool: "write", message: "m" });
    h.agents.appendEvent(run, "policy-deny", { tool: "bash", rule: "r", message: "m" });
    h.finish("a", {});
    await settle();
    expect(last(run)).toMatchObject({ status: "verified", task_outcome: "success", verifier_status: "passed", gate_exit_code: 0, policy_deny_count: 2, path_deny_count: 1, command_deny_count: 1, repair_round: 0 });
  });

  test("a failing gate overrides the worker's success with its exit code", async () => {
    const { h, settle, last } = setup({ stages: [write] });
    await settle();
    const run = h.run("a");
    h.gateResults.push(gateFail(3));
    h.finish("a", {});
    await settle();
    expect(last(run)).toMatchObject({ task_outcome: "failure", verifier_status: "gate_failed", gate_exit_code: 3 });
  });

  test("a gate that timed out has no exit code: -1", async () => {
    const { h, settle, last } = setup({ stages: [write] });
    await settle();
    const run = h.run("a");
    h.gateResults.push(gateFail(null, true));
    h.finish("a", {});
    await settle();
    expect(last(run)).toMatchObject({ verifier_status: "gate_failed", gate_exit_code: -1 });
  });

  test("a stage with no gate is unverified, with the worker's own outcome, and never passed", async () => {
    const { h, settle, last } = setup({ stages: [{ id: "write", prompt: "w" }] });
    await settle();
    const run = h.run("a");
    h.agents.updateRun(run, { outcome: "success" });
    h.finish("a", {});
    await settle();
    expect(last(run)).toMatchObject({ task_outcome: "success", verifier_status: "unverified" });
    expect(last(run)).not.toHaveProperty("gate_exit_code");
  });

  test("a gateless run that never submitted is not a success", async () => {
    const { h, settle, last } = setup({ stages: [{ id: "write", prompt: "w" }] });
    await settle();
    const run = h.run("a");
    h.agents.updateRun(run, { status: "completed", outcome: "unknown", result_json: JSON.stringify({ status: "done", summary: "(no answer)", submitted: false }) });
    await settle();
    expect(last(run)).toMatchObject({ task_outcome: "unknown", verifier_status: "unverified" });
  });

  test("a gate that crashed says nothing about the worker: env_failed", async () => {
    const { h, settle, last } = setup({ stages: [write] }, undefined, undefined, {
      runGate: async () => {
        throw new Error("spawn failed");
      },
    });
    await settle();
    const run = h.run("a");
    h.finish("a", {});
    await settle();
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    expect(last(run)).toMatchObject({ task_outcome: "unknown", verifier_status: "env_failed" });
  });
});

describe("stuck verdict", () => {
  const stuck = async (denied: boolean) => {
    const ctx = setup({ stages: [write] });
    await ctx.settle();
    const run = ctx.h.run("a");
    if (denied) ctx.h.agents.appendEvent(run, "policy-deny", { tool: "write", message: "m" });
    ctx.h.agents.updateRun(run, { status: "failed", error: "stuck: repeated the same call" });
    await ctx.settle();
    return { ...ctx, run };
  };

  test("stuck on refusals is policy_blocked", async () => {
    const { last, run } = await stuck(true);
    expect(last(run)).toMatchObject({ task_outcome: "failure", verifier_status: "policy_blocked", path_deny_count: 1 });
  });

  test("stuck with no refusal adds nothing to what the worker reported", async () => {
    const { last, run } = await stuck(false);
    expect(last(run)).toBeUndefined();
  });
});

describe("delete guard verdict", () => {
  test("the guard's hold overrides the worker's success, before any gate runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verdict-del-"));
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir });
    git("init", "-q");
    for (let i = 0; i < 60; i++) writeFileSync(join(dir, `f${i}.txt`), "x");
    git("add", ".");
    git("commit", "-qm", "base");
    const { h, settle, last } = setup({ cwd: dir, stages: [write] });
    await settle();
    const run = h.run("a");
    for (let i = 0; i < 50; i++) unlinkSync(join(dir, `f${i}.txt`));
    h.finish("a", {});
    await settle();
    expect(h.gates).toEqual([]);
    expect(last(run)).toMatchObject({ task_outcome: "failure", verifier_status: "delete_blocked" });
  });
});

describe("review and QA verdicts land on the run they judged", () => {
  const stages = [write, reviewStage];

  test("blocking findings turn the writer's earlier pass into a failure, and the last verdict is that failure", async () => {
    const { h, settle, bodies, last } = setup({ stages });
    await settle();
    const writer = h.run("a");
    h.finish("a", {});
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "success", verifier_status: "passed" });
    const reviewer = h.run("a");
    expect(reviewer).not.toBe(writer);
    h.finish("a", { findings: [finding("wrong"), finding("misleading"), finding("minor")] } as never);
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail", review_wrong_count: 1, review_misleading_count: 1, review_minor_count: 1 });
    expect(bodies.filter((b) => b.execution_id === `openseek:${reviewer}`)).toEqual([]);
  });

  test("a clean review keeps the writer passed and records the counts; the reviewer's gate is its own", async () => {
    const { h, settle, last } = setup({ stages: [write, { ...reviewStage, gate: "review-gate" }] });
    await settle();
    const writer = h.run("a");
    h.finish("a", {});
    await settle();
    const reviewer = h.run("a");
    h.finish("a", { findings: [finding("minor")] } as never);
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "success", verifier_status: "passed", review_wrong_count: 0, review_misleading_count: 0, review_minor_count: 1 });
    expect(last(reviewer)).toMatchObject({ verifier_status: "passed", gate_exit_code: 0 });
  });

  test("the repaired round reports its round; a carried thread's old findings are cleared", async () => {
    const { h, settle, last } = setup({ stages });
    await settle();
    const writer = h.run("a");
    h.finish("a", {});
    await settle();
    h.finish("a", { findings: [finding("wrong")] } as never);
    await settle();
    expect(h.run("a")).toBe(writer); // Same thread: the repair continues the writer.
    h.finish("a", {});
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "success", verifier_status: "passed", repair_round: 1, review_wrong_count: 0, review_misleading_count: 0, review_minor_count: 0 });
    expect(last(writer)).not.toHaveProperty("repaired_from_execution_id");
  });

  test("a repair on a new thread names the execution it repairs", async () => {
    const { h, settle, last } = setup({ stages: [write, reviewStage], maxCarryTokens: 1 });
    await settle();
    const first = h.run("a");
    h.agents.updateRun(first, { messages_json: JSON.stringify([{ role: "user", content: [{ type: "text", text: "x".repeat(4000) }] }]) });
    h.finish("a", {});
    await settle();
    h.finish("a", { findings: [finding("wrong")] } as never);
    await settle();
    const second = h.run("a");
    expect(second).not.toBe(first);
    h.finish("a", {});
    await settle();
    expect(last(second)).toMatchObject({ repair_round: 1, repaired_from_execution_id: `openseek:${first}` });
  });

  test("a writer on its own model gets the verdict, not an earlier thread: plan → build(model) → review", async () => {
    const { h, settle, bodies, last } = setup({ stages: [{ id: "plan", prompt: "p" }, { id: "build", prompt: "b", provider: "openai", model: "gpt-x" }, { ...reviewStage, repair: "build" }] });
    await settle();
    const plan = h.run("a");
    h.finish("a", {});
    await settle();
    const build = h.run("a");
    expect(h.ledger.job("t", "a")?.impl_run_id).toBe(plan);
    h.finish("a", {});
    await settle();
    const before = bodies.filter((b) => b.execution_id === `openseek:${plan}`).length;
    h.finish("a", { findings: [finding("wrong")] } as never);
    await settle();
    expect(last(build)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail", review_wrong_count: 1 });
    expect(bodies.filter((b) => b.execution_id === `openseek:${plan}`)).toHaveLength(before);
  });

  test("with no thread at all the verdict still lands: build(model) → review", async () => {
    const { h, settle, last } = setup({ stages: [{ id: "build", prompt: "b", provider: "openai", model: "gpt-x" }, { ...reviewStage, repair: "build" }] });
    await settle();
    const build = h.run("a");
    expect(h.ledger.job("t", "a")?.impl_run_id).toBeNull();
    h.finish("a", {});
    await settle();
    h.finish("a", { findings: [finding("wrong")] } as never);
    await settle();
    expect(last(build)).toMatchObject({ verifier_status: "product_fail" });
  });

  test("a repair names a pinned execution by its pinned id", async () => {
    const { h, settle, last } = setup({ stages: [write, reviewStage], maxCarryTokens: 1 });
    await settle();
    const first = h.run("a");
    h.agents.db.query("UPDATE runs SET env_json = ? WHERE id = ?").run(JSON.stringify({ OSP_EXECUTION_ID: "ab:c:a:t" }), first);
    h.agents.updateRun(first, { messages_json: JSON.stringify([{ role: "user", content: [{ type: "text", text: "x".repeat(4000) }] }]) });
    h.finish("a", {});
    await settle();
    h.finish("a", { findings: [finding("wrong")] } as never);
    await settle();
    const second = h.run("a");
    h.finish("a", {});
    await settle();
    expect(last(second)).toMatchObject({ repaired_from_execution_id: "ab:c:a:t" });
  });

  test("a QA failure marks the job's writer, not the QA run", async () => {
    const { h, settle, bodies, last } = setup({ stages: [{ id: "write", prompt: "w" }, { id: "qa", prompt: "q", role: "qa", repair: "write" }] });
    await settle();
    const writer = h.run("a");
    h.finish("a", {});
    await settle();
    const qa = h.run("a");
    h.finish("a", { status: "failed", summary: "broken" });
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail" });
    expect(bodies.filter((b) => b.execution_id === `openseek:${qa}`)).toEqual([]);
  });
});

describe("root's decisions and failed batches", () => {
  const held = async () => {
    const ctx = setup({ stages: [write, { ...reviewStage, repairRounds: 0 }] });
    await ctx.settle();
    const writer = ctx.h.run("a");
    ctx.h.finish("a", {});
    await ctx.settle();
    ctx.h.finish("a", { findings: [finding("wrong")] } as never);
    await ctx.settle();
    expect(ctx.h.ledger.job("t", "a")?.status).toBe("held");
    return { ...ctx, writer };
  };

  test("accept turns the writer's product_fail into a success nothing verified", async () => {
    const { h, settle, last, writer } = await held();
    expect(last(writer)).toMatchObject({ task_outcome: "failure" });
    h.ledger.addAction("t", "accept", "a", null, h.clock);
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "success", verifier_status: "unverified" });
  });

  test("skip claims nothing", async () => {
    const { h, settle, last, writer } = await held();
    h.ledger.addAction("t", "skip", "a", null, h.clock);
    await settle();
    expect(last(writer)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail" });
  });

  test("reject of a held job fails its writer", async () => {
    const { h, settle, last } = setup({ stages: [write] });
    await settle();
    const run = h.run("a");
    h.gateResults.push(gateFail(1), gateFail(1), gateFail(1));
    for (let i = 0; i < 3; i++) {
      h.finish("a", {});
      await settle();
    }
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    h.gateResults.length = 0;
    h.ledger.addAction("t", "reject", "a", "no", h.clock);
    await settle();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
    expect(last(run)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail" });
  });

  test("reject of a running job fails its writer once the worker is gone", async () => {
    const { h, settle, last } = setup({ stages: [write] });
    await settle();
    const run = h.run("a");
    h.ledger.addAction("t", "reject", "a", "no", h.clock);
    await settle();
    expect(last(run)).toBeUndefined();
    h.agents.updateRun(run, { status: "cancelled" });
    await settle();
    expect(h.ledger.job("t", "a")?.status).toBe("failed");
    expect(last(run)).toMatchObject({ task_outcome: "failure", verifier_status: "product_fail" });
  });

  test("a failed batch reports its members' writers as env_failed", async () => {
    const { h, settle, last, verdicts } = setup({ seats: 5, stages: [{ id: "w", prompt: "w" }, { id: "i", prompt: "i", batch: { min: 1 } }] });
    await settle();
    const writer = h.run("a");
    h.finish("a", {});
    await settle();
    let b = h.ledger.batches("t").at(-1);
    for (let n = 0; n < 40; n++) {
      b = h.ledger.batch(b?.id ?? 0) ?? undefined;
      if (b?.status !== "building") break;
      h.agents.updateRun(b.run_id ?? "", { status: "failed", error: "provider: 503" });
      await h.sched.tick();
      h.clock += 10 * 60_000;
      await h.sched.tick();
      await h.sched.tick();
    }
    await verdicts.flush();
    expect(b?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("batch_failed");
    expect(last(writer)).toMatchObject({ task_outcome: "unknown", verifier_status: "env_failed" });
  });
});

describe("reporting must not get in the fleet's way", () => {
  const verdictsWith = (fetchFn: typeof fetch, log: (line: string) => void) => {
    const ledger = new FleetLedger(":memory:");
    const agents = new AgentStore(":memory:");
    const run = agents.createRun({ cwd: "/tmp", prompt: "SECRET PROMPT" });
    ledger.seedJobs("t", [{ id: "a" }]);
    ledger.updateJob("t", "a", { impl_run_id: run.id });
    return { v: new FleetVerdicts(ledger, agents, () => ({ url: "http://osp", client: "c" }), fetchFn, log), job: ledger.job("t", "a") as JobRow, run };
  };

  test("a failed POST is retried once and a retry that works logs nothing", async () => {
    let calls = 0;
    const logs: string[] = [];
    const fetchFn = (async () => {
      calls += 1;
      if (calls === 1) throw new Error("timeout");
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const { v, job } = verdictsWith(fetchFn, (l) => logs.push(l));
    v.implRejected("t", job);
    await v.flush();
    expect(calls).toBe(2);
    expect(logs).toEqual([]);
  });

  test("two failures log one drop, with ids and no content, and send no more", async () => {
    let calls = 0;
    const logs: string[] = [];
    const fetchFn = (async () => {
      calls += 1;
      return new Response("nope", { status: 500 });
    }) as unknown as typeof fetch;
    const { v, job, run } = verdictsWith(fetchFn, (l) => logs.push(l));
    v.implRejected("t", job);
    await v.flush();
    expect(calls).toBe(2);
    expect(logs).toEqual([`[fleet t] osp verdict dropped after a retry: run=${run.id} status=product_fail`]);
  });

  test("osp down, or a resolver that throws: the job still advances", async () => {
    const down = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const a = setup({ stages: [write] }, undefined, down);
    await a.settle();
    a.h.finish("a", {});
    await a.settle();
    expect(a.h.ledger.job("t", "a")?.status).toBe("done");
    const b = setup({ stages: [write] }, () => {
      throw new Error("no config");
    });
    await b.settle();
    b.h.finish("a", {});
    await b.settle();
    expect(b.h.ledger.job("t", "a")?.status).toBe("done");
    expect(b.bodies).toEqual([]);
  });

  test("no target, no report", async () => {
    const { h, settle, bodies } = setup({ stages: [write] }, () => null);
    await settle();
    h.finish("a", {});
    await settle();
    expect(bodies).toEqual([]);
  });

  test("reports for one run go in the order they were made, however long the first takes", async () => {
    const ledger = new FleetLedger(":memory:");
    const agents = new AgentStore(":memory:");
    const run = agents.createRun({ cwd: "/tmp", prompt: "p" });
    ledger.seedJobs("t", [{ id: "a" }]);
    ledger.addStageRun({ pipeline: "t", job_id: "a", stage: "s", attempt: 0, run_id: run.id, status: "dispatched", started_at: 1 });
    ledger.updateJob("t", "a", { impl_run_id: run.id });
    const job = ledger.job("t", "a");
    if (!job) throw new Error("no job");
    const arrived: unknown[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const fetchFn = (async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Body;
      if (first) {
        first = false;
        await held;
      }
      arrived.push(body.verifier_status);
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const v = new FleetVerdicts(ledger, agents, () => ({ url: "http://osp", client: "c" }), fetchFn);
    v.passed("t", job, 1, 0);
    v.implRejected("t", job);
    await Bun.sleep(5);
    release();
    await v.flush();
    expect(arrived).toEqual(["passed", "product_fail"]);
  });
});
