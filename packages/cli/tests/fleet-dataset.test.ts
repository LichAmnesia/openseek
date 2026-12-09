// `fleet dataset`: labels come from the ledger, and a job never sits on both sides of the split.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenSeekMessage } from "@openseek/provider";
import { AgentStore } from "../src/agent/store.ts";
import { NUDGE } from "../src/agent/submit-result.ts";
import { runFleetCli } from "../src/fleet-cli.ts";
import { runDatasetCommand } from "../src/fleet/dataset-cli.ts";
import { alignReasoning, type CapturedTurn, redactString, toWireAll } from "../src/fleet/dataset-messages.ts";
import { turnPolicyPairs } from "../src/fleet/dataset-pairs.ts";
import { reward } from "../src/fleet/dataset-reward.ts";
import { buildDataset, resolvePipelines, splitOf } from "../src/fleet/dataset.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";

const text = (role: "system" | "user", t: string): OpenSeekMessage => ({ role, content: [{ type: "text", text: t }] });
const call = (id: string, name: string, args: unknown, thinking?: string): OpenSeekMessage => ({
  role: "assistant",
  content: [...(thinking ? [{ type: "thinking" as const, text: thinking }] : []), { type: "tool_call", toolCallId: id, toolName: name, args }],
  ...(thinking ? { reasoningContent: thinking } : {}),
});
const ok = (id: string, out = "# exit 0\nfine"): OpenSeekMessage => ({ role: "tool", content: [{ type: "tool_result", toolCallId: id, result: { kind: "text", text: out }, isError: false }] });
const refused = (id: string, message: string): OpenSeekMessage => ({ role: "tool", content: [{ type: "tool_result", toolCallId: id, result: { kind: "error", message }, isError: true }] });
const submit = (id = "sub"): OpenSeekMessage[] => [call(id, "submit_result", { status: "done", summary: "s" }), ok(id, "result recorded (status=done). Stop now.")];
const base = (prompt = "do it"): OpenSeekMessage[] => [text("system", "sys"), text("user", prompt)];

function world() {
  const ledger = new FleetLedger(":memory:");
  const agents = new AgentStore(":memory:");
  let clock = 1000;
  const addRun = (pipeline: string, jobId: string, stage: string, status: string, messages: OpenSeekMessage[] | null, opts: { denies?: Array<{ tool: string; rule?: string; message: string }>; prompt?: string; gate?: string | null; compact?: boolean; result?: unknown; env?: Record<string, string> } = {}) => {
    if (!ledger.job(pipeline, jobId)) ledger.seedJobs(pipeline, [{ id: jobId }]);
    const run = agents.createRun({ cwd: "/repo", prompt: opts.prompt ?? "do it", model: "qwen", ...(opts.env ? { env: opts.env } : {}) });
    agents.updateRun(run.id, { status: "completed", messages_json: messages ? JSON.stringify(messages) : null, result_json: JSON.stringify(opts.result ?? { status: "done", summary: "s" }) });
    for (const d of opts.denies ?? []) agents.appendEvent(run.id, "policy-deny", d);
    if (opts.compact) agents.appendEvent(run.id, "compact", { strategy: "clear-results" });
    clock += 10;
    const id = ledger.addStageRun({ pipeline, job_id: jobId, stage, attempt: 0, run_id: run.id, status: "dispatched", started_at: clock });
    ledger.finishStageRun(id, { status: status as never, summary: "s", gate_output: opts.gate === undefined ? "gate ok" : opts.gate }, clock + 5);
    return run.id;
  };
  /** Another dispatch on an existing thread. */
  const addAttempt = (runId: string, pipeline: string, jobId: string, stage: string, status: string, opts: { gate?: string | null } = {}) => {
    if (!ledger.job(pipeline, jobId)) ledger.seedJobs(pipeline, [{ id: jobId }]);
    clock += 10;
    const id = ledger.addStageRun({ pipeline, job_id: jobId, stage, attempt: 0, run_id: runId, status: "dispatched", started_at: clock });
    ledger.finishStageRun(id, { status: status as never, summary: "s", gate_output: opts.gate === undefined ? "gate ok" : opts.gate }, clock + 5);
  };
  const build = (pipelines = ["p"], over: { seed?: string; holdoutRatio?: number; content?: Database } = {}) => buildDataset({ ledger, agents, pipelines, seed: over.seed ?? "42", holdoutRatio: over.holdoutRatio ?? 0, ...(over.content ? { content: over.content } : {}) });
  return { ledger, agents, addRun, addAttempt, build, tick: (ms: number) => (clock += ms), now: () => clock };
}

const NOTE = text("user", "The stage gate failed:\n$ test\nno\n\nFix the problem, then call submit_result again.");
const NEXT = text("user", "Next stage: docs\n\nwrite docs");
const golden = (prompt?: string): OpenSeekMessage[] => [...base(prompt), call("c1", "write", { path: "a.ts", content: "x" }, "thinking"), ok("c1"), ...submit()];
const sft = (b: ReturnType<ReturnType<typeof world>["build"]>) => b.rows.sft.train;
const pairs = (b: ReturnType<ReturnType<typeof world>["build"]>, kind: string) => b.rows.dpo.train.filter((r) => r.pair_kind === kind);

describe("split", () => {
  test("by job id and seed alone, so a job that ran in two pipelines stays on one side", () => {
    const w = world();
    const ids = Array.from({ length: 200 }, (_, i) => `job-${i}`);
    for (const id of ids) {
      w.addRun("p-a", id, "s", "passed", golden());
      w.addRun("p-b", id, "t", "passed", golden());
    }
    const b = w.build(["p-a", "p-b"], { holdoutRatio: 0.2 });
    for (const format of ["sft", "grpo"] as const) {
      const train = new Set(b.rows[format].train.map((r) => r.job_id));
      const holdout = new Set(b.rows[format].holdout.map((r) => r.job_id));
      expect([...train].filter((j) => holdout.has(j))).toEqual([]);
      expect(holdout.size).toBeGreaterThan(20);
      expect(holdout.size).toBeLessThan(70);
    }
    expect(splitOf("42", "x", 0.5)).toBe(splitOf("42", "x", 0.5));
    expect(ids.some((id) => splitOf("1", id, 0.5) !== splitOf("2", id, 0.5))).toBe(true);
  });

  test("dpo rows go to the side of their job", () => {
    const w = world();
    const denyMsg = "path not allowed: /wrong";
    for (let i = 0; i < 60; i++) {
      const id = `job-${i}`;
      w.addRun("p", id, "s", "failed", [...base(), call(`b${i}`, "write", { path: "/wrong" }), refused(`b${i}`, denyMsg), call(`g${i}`, "write", { path: "a" }), ok(`g${i}`), ...submit(`u${i}`)], { denies: [{ tool: "write", message: denyMsg }] });
      w.addRun("p", id, "t", "gate_failed", golden());
      w.addRun("p", id, "t", "passed", golden());
    }
    const b = w.build(["p"], { holdoutRatio: 0.3 });
    expect(b.rows.dpo.holdout.length).toBeGreaterThan(0);
    expect(b.rows.dpo.train.length).toBeGreaterThan(0);
    for (const side of ["train", "holdout"] as const) for (const r of b.rows.dpo[side]) expect(splitOf("42", String(r.job_id), 0.3)).toBe(side);
    const kinds = new Set([...b.rows.dpo.holdout].map((r) => r.pair_kind));
    expect(kinds).toEqual(new Set(["turn_policy_repair", "stage_attempt_repair"]));
    const train = new Set(b.rows.dpo.train.map((r) => r.job_id));
    expect(b.rows.dpo.holdout.filter((r) => train.has(r.job_id))).toEqual([]);
  });

  test("a pipeline name is exact first, then a prefix", () => {
    const w = world();
    for (const p of ["ob-a", "ob-b", "obx"]) w.ledger.seedJobs(p, [{ id: "j" }]);
    expect(resolvePipelines(w.ledger, "ob")).toEqual(["ob-a", "ob-b"]);
    expect(resolvePipelines(w.ledger, "ob-a")).toEqual(["ob-a"]);
    expect(resolvePipelines(w.ledger, "nope")).toEqual([]);
  });
});

describe("sft", () => {
  test("wire shape: reasoning and tool calls survive, and the row ends on submit_result", () => {
    const w = world();
    const run = w.addRun("p", "j", "impl", "passed", golden());
    const [row] = sft(w.build());
    expect(row?.id).toBe(`p:j:impl:${run}`);
    const messages = row?.messages as Array<Record<string, unknown>>;
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
    expect(messages[2]).toEqual({ role: "assistant", reasoning_content: "thinking", tool_calls: [{ id: "c1", type: "function", function: { name: "write", arguments: '{"path":"a.ts","content":"x"}' } }] });
    expect(messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: JSON.stringify({ kind: "text", text: "# exit 0\nfine" }) });
    expect((messages[4]?.tool_calls as Array<{ function: { name: string } }>)[0]?.function.name).toBe("submit_result");
    expect(row?.metadata).toMatchObject({ turns: 2, gate_passed: true, review_blocking: 0, first_pass: true, path_deny_count: 0 });
  });

  test("a tool result is what the model saw: no file bodies", () => {
    const m: OpenSeekMessage = { role: "tool", content: [{ type: "tool_result", toolCallId: "c", result: { kind: "diff", before: "SECRET_OLD", after: "SECRET_NEW", path: "a" } }] };
    expect(toWireAll([m])[0]?.content).toBe('{"kind":"diff","path":"a"}');
  });

  test.each([
    ["not passed", { status: "gate_failed" }, "not_passed"],
    ["path denied", { denies: [{ tool: "write", message: "nope" }] }, "path_deny"],
    ["compacted", { compact: true }, "compacted"],
    ["no messages", { messages: null }, "no_messages"],
    ["nudged", { messages: [...base(), text("user", NUDGE), ...submit()] }, "nudged"],
    ["never submitted", { messages: [...base(), call("c", "write", {}), ok("c")] }, "no_submit"],
    ["said not submitted", { result: { status: "done", summary: "x", submitted: false } }, "no_submit"],
  ] as const)("%s is left out and counted", (_name, over, reason) => {
    const w = world();
    const o = over as { status?: string; messages?: OpenSeekMessage[] | null; denies?: Array<{ tool: string; message: string }>; compact?: boolean; result?: unknown };
    w.addRun("p", "j", "impl", o.status ?? "passed", o.messages === undefined ? golden() : o.messages, o);
    const b = w.build();
    expect(sft(b)).toEqual([]);
    expect(b.manifest.skipped.sft?.[reason]).toBe(1);
  });

  test("a command denial alone stays, as the spec filters path denials; the threshold line counts only zero-denial rows", () => {
    const w = world();
    w.addRun("p", "j", "impl", "passed", golden(), { denies: [{ tool: "bash", rule: "no-delete", message: "nope" }] });
    const b = w.build();
    expect(sft(b)).toHaveLength(1);
    expect(b.manifest.thresholds[0]?.actual).toBe(0);
  });

  test("rejected later: a QA failure with no later pass, or a rerun at the same stage in another pipeline", () => {
    const w = world();
    w.addRun("p", "rejected", "impl", "passed", golden());
    w.addRun("p", "rejected", "qa", "product_fail", golden());
    w.addRun("p", "repaired", "spec", "passed", golden());
    w.addRun("p", "repaired", "impl", "passed", golden());
    w.addRun("p", "repaired", "qa", "product_fail", golden());
    const finalImpl = w.addRun("p", "repaired", "impl", "passed", golden());
    w.addRun("p", "repaired", "qa", "passed", golden());
    w.addRun("p-1", "rerun", "impl", "passed", golden());
    const rerun = w.addRun("p-2", "rerun", "impl", "passed", golden());
    const b = w.build(["p", "p-1", "p-2"]);
    const ids = sft(b).map((r) => String(r.id));
    expect(ids.filter((i) => i.includes("rejected"))).toEqual([]);
    expect(ids.some((i) => i.endsWith(finalImpl))).toBe(true);
    expect(ids.filter((i) => i.includes(":repaired:spec:"))).toHaveLength(1); // The later QA pass cleared the rejection.
    expect(ids.filter((i) => i.includes(":repaired:impl:"))).toHaveLength(1); // Only the final attempt.
    expect(ids.filter((i) => i.includes(":rerun:"))).toEqual([`p-2:rerun:impl:${rerun}`]);
  });

  test("a job root rejected gives no positives", () => {
    const w = world();
    w.addRun("p", "j", "impl", "passed", golden());
    w.ledger.updateJob("p", "j", { status: "failed" });
    expect(w.build().manifest.skipped.sft?.job_rejected).toBe(1);
  });

  test("a rejection in another pipeline of the group counts", () => {
    const w = world();
    w.addRun("p-impl", "j", "impl", "passed", golden());
    w.addRun("p-qa", "j", "qa", "product_fail", golden());
    const b = w.build(["p-impl", "p-qa"]);
    expect(sft(b)).toEqual([]);
    expect(b.manifest.skipped.sft?.downstream_rejected).toBe(1);
  });

  test("root's reject in one pipeline covers earlier runs in the group, not a later rerun", () => {
    const w = world();
    w.addRun("p-a", "j", "impl", "gate_failed", golden());
    w.addRun("p-b", "j", "other", "passed", golden());
    w.ledger.updateJob("p-a", "j", { status: "failed" }, w.now() + 100);
    w.tick(1000);
    const later = w.addRun("p-c", "j", "later", "passed", golden());
    const b = w.build(["p-a", "p-b", "p-c"]);
    expect(sft(b).map((r) => r.id)).toEqual([`p-c:j:later:${later}`]);
    expect(b.manifest.skipped.sft?.job_rejected).toBe(1);
  });

  test("an older ledger's review with a QA stage before it still lands on the writer", () => {
    const w = world();
    const impl = w.addRun("p", "j", "impl", "passed", golden());
    const qa = w.addRun("p", "j", "qa", "passed", golden());
    const reviewer = w.addRun("p", "j", "check", "passed", golden());
    for (const [run, stage, role] of [[impl, "impl", "impl"], [qa, "qa", "qa"], [reviewer, "check", "qa"]] as const) w.ledger.event("p", "j", "dispatch", { stage, run, role }, w.now());
    w.ledger.event("p", "j", "review-findings", { stage: "check", run: reviewer, blocking: 1 }, w.now() + 1);
    const rows = w.build().rows.grpo.train;
    const of = (stage: string) => (rows.find((r) => r.stage === stage)?.trajectories as Array<{ review_blocking: number }>)[0]?.review_blocking;
    expect([of("impl"), of("qa")]).toEqual([1, 0]);
  });

  test("findings count against the reviewed writer only: not an upstream stage, not the reviewer", () => {
    for (const named of [true, false]) {
      const w = world();
      const spec = w.addRun("p", "j", "spec", "passed", golden());
      const impl = w.addRun("p", "j", "impl", "passed", golden());
      const reviewer = w.addRun("p", "j", "check", "passed", golden());
      for (const [run, stage, role] of [[spec, "spec", "impl"], [impl, "impl", "impl"], [reviewer, "check", "qa"]] as const) w.ledger.event("p", "j", "dispatch", { stage, run, role }, w.now());
      w.ledger.event("p", "j", "review-findings", { stage: "check", run: reviewer, blocking: 2, ...(named ? { reviewed: impl } : {}) }, w.now() + 1);
      const rows = w.build().rows.grpo.train;
      const of = (stage: string) => (rows.find((r) => r.stage === stage)?.trajectories as Array<{ review_blocking: number }>)[0]?.review_blocking;
      expect([of("spec"), of("impl"), of("check")]).toEqual([0, 2, 0]);
    }
  });
});

describe("turn_policy_repair", () => {
  const denyMsg = "path not allowed: /wrong/a.ts";
  const repairRun = (next: OpenSeekMessage[]): OpenSeekMessage[] => [...base(), call("bad", "write", { path: "/wrong/a.ts" }, "wrong idea"), refused("bad", denyMsg), ...next];

  test("the refused call and the call that then worked share the context before the refusal", () => {
    const w = world();
    const run = w.addRun("p", "j", "impl", "failed", [...repairRun([call("good", "write", { path: "a.ts" }, "sorry, it was denied"), ok("good")]), ...submit()], { denies: [{ tool: "write", message: denyMsg }] });
    const [row] = pairs(w.build(), "turn_policy_repair");
    expect(row?.id).toMatch(new RegExp(`^dpo:turn_policy:${run}:seq\\d+$`));
    expect(row?.deny_rule).toBe("path-policy");
    expect(row?.prompt).toEqual([{ role: "system", content: "sys" }, { role: "user", content: "do it" }]);
    expect(row?.rejected).toEqual([{ role: "assistant", tool_calls: [{ id: "bad", type: "function", function: { name: "write", arguments: '{"path":"/wrong/a.ts"}' } }] }]);
    // The refusal is erased, so reasoning that talks about it must not come along.
    expect(row?.chosen).toEqual([{ role: "assistant", tool_calls: [{ id: "good", type: "function", function: { name: "write", arguments: '{"path":"a.ts"}' } }] }]);
  });

  test("k=2: a second refusal in between; the rule name is kept for the command policy", () => {
    const ms = [...base(), call("b1", "bash", { command: "git push" }), refused("b1", "no git"), call("b2", "bash", { command: "git push -f" }), refused("b2", "no git"), call("g", "bash", { command: "ls" }), ok("g")];
    const { pairs: p, skipped } = turnPolicyPairs(ms, [{ seq: 5, tool: "bash", rule: "deny:git *", message: "no git" }, { seq: 8, tool: "bash", rule: "deny:git *", message: "no git" }]);
    expect(skipped).toEqual({});
    expect(p.map((x) => [x.rejectedIndex, x.chosenIndex, x.rule])).toEqual([[2, 6, "deny:git *"], [4, 6, "deny:git *"]]);
  });

  test("a killed or timed-out command is no success: `# exit ?`", () => {
    const { pairs: p, skipped } = turnPolicyPairs(repairRun([call("g", "write", { path: "a.ts" }), ok("g", "# exit ?\n## stderr\nkilled")]), [{ seq: 3, tool: "write", message: denyMsg }]);
    expect(p).toEqual([]);
    expect(skipped.no_successful_retry).toBe(1);
  });

  test("a chosen turn whose sibling call failed is no correction", () => {
    const both: OpenSeekMessage = { role: "assistant", content: [{ type: "tool_call", toolCallId: "g", toolName: "write", args: { path: "a.ts" } }, { type: "tool_call", toolCallId: "s", toolName: "bash", args: { command: "false" } }] };
    const { pairs: p } = turnPolicyPairs(repairRun([both, ok("g"), ok("s", "# exit 1\n")]), [{ seq: 3, tool: "write", message: denyMsg }]);
    expect(p).toEqual([]);
    const fine = turnPolicyPairs(repairRun([both, ok("g"), ok("s")]), [{ seq: 3, tool: "write", message: denyMsg }]);
    expect(fine.pairs).toHaveLength(1);
  });

  test("a turn with a refused call is no correction, even if another of its calls worked", () => {
    const mixed: OpenSeekMessage = { role: "assistant", content: [{ type: "tool_call", toolCallId: "m1", toolName: "write", args: { path: "/wrong/b.ts" } }, { type: "tool_call", toolCallId: "m2", toolName: "write", args: { path: "b.ts" } }] };
    const { pairs: p } = turnPolicyPairs(repairRun([mixed, refused("m1", denyMsg), ok("m2")]), [{ seq: 3, tool: "write", message: denyMsg }, { seq: 6, tool: "write", message: denyMsg }]);
    expect(p).toEqual([]);
  });

  test("k=2: another tool in between, then the same tool works", () => {
    const { pairs: p } = turnPolicyPairs(repairRun([call("x", "read", {}), ok("x"), call("g", "write", { path: "a.ts" }), ok("g")]), [{ seq: 3, tool: "write", message: denyMsg }]);
    expect(p.map((x) => [x.rejectedIndex, x.chosenIndex])).toEqual([[2, 6]]);
  });

  test.each([
    ["another tool came next", [call("g", "read", { path: "a.ts" }), ok("g")], "no_successful_retry"],
    ["the retry failed", [call("g", "write", { path: "a.ts" }), { role: "tool", content: [{ type: "tool_result", toolCallId: "g", result: { kind: "error", message: "disk" }, isError: true }] } as OpenSeekMessage], "no_successful_retry"],
    ["the retry exited non-zero", [call("g", "write", { path: "a.ts" }), ok("g", "# exit 1\nno")], "no_successful_retry"],
    ["too far away: k=3", [call("x", "read", {}), ok("x"), call("y", "read", {}), ok("y"), call("g", "write", { path: "a.ts" }), ok("g")], "no_successful_retry"],
    ["a user turn in between", [text("user", "try again"), call("g", "write", { path: "a.ts" }), ok("g")], "interrupted_by_user_turn"],
    ["the run stopped there", [], "no_followup_turn"],
  ])("no pair when %s", (_name, next, why) => {
    const { pairs: p, skipped } = turnPolicyPairs(repairRun(next), [{ seq: 3, tool: "write", message: denyMsg }]);
    expect(p).toEqual([]);
    expect(skipped[why as keyof typeof skipped]).toBe(1);
  });

  test("a deny event with no matching stored result is counted, not guessed", () => {
    const { pairs: p, skipped } = turnPolicyPairs([...base(), call("c", "write", {}), ok("c")], [{ seq: 3, tool: "write", message: "gone" }]);
    expect(p).toEqual([]);
    expect(skipped.deny_not_in_messages).toBe(1);
  });

  test("a compacted run gives no pairs", () => {
    const w = world();
    w.addRun("p", "j", "impl", "failed", repairRun([call("g", "write", { path: "a.ts" }), ok("g")]), { denies: [{ tool: "write", message: denyMsg }], compact: true });
    const b = w.build();
    expect(pairs(b, "turn_policy_repair")).toEqual([]);
    expect(b.manifest.skipped.dpo_turn?.compacted).toBe(1);
  });
});

describe("stage_attempt_repair", () => {
  test("a gate failure and the later pass share the failed run's prompt; the retry's note does not break the match", () => {
    const w = world();
    const bad = w.addRun("p", "j", "impl", "gate_failed", golden());
    const good = w.addRun("p", "j", "impl", "passed", golden("do it"), { prompt: "do it\n\n---\nNote from the previous attempt:\nfix the test" });
    const [row] = pairs(w.build(), "stage_attempt_repair");
    expect(row?.id).toBe(`dpo:stage_attempt:${bad}:${good}`);
    expect(row?.fail_kind).toBe("gate_failed");
    expect((row?.prompt as unknown[]).length).toBe(2);
    expect((row?.chosen as Array<{ role: string }>).at(-1)?.role).toBe("assistant");
  });

  test.each([
    ["no later pass", (w: ReturnType<typeof world>) => w.addRun("p", "j", "impl", "gate_failed", golden()), "no_later_pass"],
    [
      "another prompt",
      (w: ReturnType<typeof world>) => {
        w.addRun("p", "j", "impl", "gate_failed", golden());
        w.addRun("p", "j", "impl", "passed", golden(), { prompt: "something else" });
      },
      "prompt_mismatch",
    ],
    [
      "the pass had a path denial",
      (w: ReturnType<typeof world>) => {
        w.addRun("p", "j", "impl", "gate_failed", golden());
        w.addRun("p", "j", "impl", "passed", golden(), { denies: [{ tool: "write", message: "m" }] });
      },
      "chosen_path_deny",
    ],
  ])("skipped: %s", (_name, fill, why) => {
    const w = world();
    fill(w);
    const b = w.build();
    expect(pairs(b, "stage_attempt_repair")).toEqual([]);
    expect(b.manifest.skipped.dpo_stage?.[why as string]).toBe(1);
  });

  test("a carried thread is never a chosen answer: gate notes and other stages stay out", () => {
    const w = world();
    w.addRun("p", "j", "impl", "gate_failed", golden());
    // Passed on its second attempt, on one thread.
    const retried = w.addRun("p", "j", "impl", "gate_failed", [...golden(), NOTE, ...submit("s2")]);
    w.addAttempt(retried, "p", "j", "impl", "passed");
    w.addRun("p", "k", "impl", "gate_failed", golden());
    // Passed first time, then went on to another stage on the same thread.
    const nextStage = w.addRun("p", "k", "impl", "passed", [...golden(), NEXT, ...submit("s2")]);
    w.addAttempt(nextStage, "p", "k", "docs", "passed");
    const b = w.build();
    expect(pairs(b, "stage_attempt_repair")).toEqual([]);
    expect(b.manifest.skipped.dpo_stage?.chosen_carried_thread).toBe(2);
    expect(JSON.stringify(b.rows.dpo)).not.toContain("The stage gate failed");
    expect(JSON.stringify(b.rows.dpo)).not.toContain("Next stage: docs");
  });

  test("two gate failures on one thread give one row, its first attempt only", () => {
    const w = world();
    const thread = w.addRun("p", "j", "impl", "gate_failed", [...golden(), NOTE, call("c2", "write", { path: "b.ts" }), ok("c2"), ...submit("s2")]);
    w.addAttempt(thread, "p", "j", "impl", "gate_failed");
    w.addRun("p", "j", "impl", "passed", golden());
    const b = w.build();
    const rows = pairs(b, "stage_attempt_repair");
    expect(rows).toHaveLength(1);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(b.manifest.skipped.dpo_stage?.rejected_not_first_on_thread).toBe(1);
    const rejected = JSON.stringify(rows[0]?.rejected);
    expect(rejected).toContain('"c1"');
    expect(rejected).not.toContain("The stage gate failed");
    expect(rejected).not.toContain('"c2"');
  });

  test("a QA rejection pairs the writers, not the QA runs", () => {
    const w = world();
    const first = w.addRun("p", "j", "impl", "passed", golden());
    w.addRun("p", "j", "qa", "product_fail", golden());
    w.ledger.event("p", "j", "repair", { from: "qa", to: "impl", round: 1 }, w.tick(1));
    w.tick(10);
    const second = w.addRun("p", "j", "impl", "passed", golden());
    w.addRun("p", "j", "qa", "passed", golden());
    const rows = pairs(w.build(), "stage_attempt_repair");
    expect(rows.map((r) => r.id)).toEqual([`dpo:stage_attempt:${first}:${second}`]);
    expect(rows[0]?.fail_kind).toBe("product_fail");
  });
});

describe("grpo", () => {
  test("the reward follows the spec's formula, each penalty capped", () => {
    const t = { gatePassed: true, reviewBlocking: 0, submitted: true, pathDenies: 0, commandDenies: 0, turns: 5 };
    expect(reward(t, 5)).toBe(1.7);
    expect(reward({ ...t, gatePassed: false }, 5)).toBe(0.7);
    expect(reward({ ...t, reviewBlocking: 1 }, 5)).toBe(1.2);
    expect(reward({ ...t, submitted: false }, 5)).toBe(1.5);
    expect(reward({ ...t, pathDenies: 9 }, 5)).toBe(0.7);
    expect(reward({ ...t, commandDenies: 9 }, 5)).toBe(1.1);
    expect(reward({ ...t, turns: 9 }, 5)).toBe(1.5);
    expect(reward({ ...t, turns: 2 }, 5)).toBe(1.7);
  });

  test("median turns come from the train side: a long holdout run moves no reward", () => {
    const w = world();
    const long = [...base(), ...Array.from({ length: 40 }, (_, i) => [call(`c${i}`, "read", {}), ok(`c${i}`)]).flat(), ...submit()];
    const trainJob = Array.from({ length: 50 }, (_, i) => `j${i}`).find((id) => splitOf("42", id, 0.5) === "train") as string;
    const holdoutJob = Array.from({ length: 50 }, (_, i) => `j${i}`).find((id) => splitOf("42", id, 0.5) === "holdout") as string;
    w.addRun("p", trainJob, "impl", "passed", golden());
    const before = w.build(["p"], { holdoutRatio: 0.5 }).manifest.median_turns.impl;
    w.addRun("p", holdoutJob, "impl", "passed", long);
    const b = w.build(["p"], { holdoutRatio: 0.5 });
    expect(b.manifest.median_turns.impl).toBe(before as number);
    expect(b.rows.grpo.holdout[0]?.median_turns).toBe(before as number);
    expect((b.rows.grpo.holdout[0]?.trajectories as Array<{ turns: number; reward: number }>)[0]?.turns).toBe(41);
  });

  test("one row per (job, stage), every attempt with its reward; a gateless pass earns no gate credit", () => {
    const w = world();
    w.addRun("p", "j", "impl", "gate_failed", golden());
    w.addRun("p", "j", "impl", "passed", golden());
    w.addRun("p", "j", "free", "passed", golden(), { gate: null });
    w.addRun("p", "j", "impl2", "cancelled", golden());
    const rows = w.build().rows.grpo.train;
    const impl = rows.find((r) => r.stage === "impl");
    expect((impl?.trajectories as Array<{ status: string; reward: number }>).map((t) => [t.status, t.reward])).toEqual([["gate_failed", 0.7], ["passed", 1.7]]);
    expect((rows.find((r) => r.stage === "free")?.trajectories as Array<{ gate_passed: boolean }>)[0]?.gate_passed).toBe(false);
    expect(rows.some((r) => r.stage === "impl2")).toBe(false);
  });
});

describe("grpo on a carried thread", () => {
  const steps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => [call(`${tag}${i}`, "read", {}), ok(`${tag}${i}`)]).flat();

  test("a thread that passed on its retry is one passed trajectory, not a failure", () => {
    const w = world();
    const run = w.addRun("p", "j", "impl", "gate_failed", [...base(), ...steps(2, "a"), ...submit("s1"), NOTE, ...steps(1, "b"), ...submit("s2")]);
    w.addAttempt(run, "p", "j", "impl", "passed");
    const b = w.build();
    const trajectories = b.rows.grpo.train[0]?.trajectories as Array<Record<string, unknown>>;
    expect(trajectories).toHaveLength(1);
    expect(trajectories[0]).toMatchObject({ run_id: run, status: "passed", attempts: 2, gate_passed: true, submitted: true, turns: 5, reward: 1.7 });
    expect(b.manifest.median_turns.impl).toBe(5);
    expect(b.manifest.skipped.grpo).toEqual({});
  });

  test("a later stage on the thread keeps its turns and its denials", () => {
    const w = world();
    const run = w.addRun("p", "j", "impl", "passed", [...base(), ...steps(1, "a"), ...submit("s1"), NEXT, ...steps(20, "b"), ...submit("s2")]);
    w.addAttempt(run, "p", "j", "docs", "passed");
    w.agents.appendEvent(run, "policy-deny", { tool: "write", message: "m" }, w.now() + 1);
    const b = w.build();
    const impl = b.rows.grpo.train.find((r) => r.stage === "impl");
    expect((impl?.trajectories as Array<Record<string, unknown>>)[0]).toMatchObject({ turns: 2, path_deny_count: 0 });
    expect(b.manifest.median_turns.impl).toBe(2);
    expect(b.rows.grpo.train.some((r) => r.stage === "docs")).toBe(false);
    expect(b.manifest.skipped.grpo?.thread_continues_other_stage).toBe(1);
  });

  test("a thread that does not add up is skipped, not guessed", () => {
    const w = world();
    const run = w.addRun("p", "j", "impl", "gate_failed", golden());
    w.addAttempt(run, "p", "j", "impl", "passed");
    const b = w.build();
    expect(b.rows.grpo.train).toEqual([]);
    expect(b.manifest.skipped.grpo?.thread_not_segmented).toBe(1);
  });
});

describe("osp content store", () => {
  function contentDb() {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE captured_turns (request_id TEXT PRIMARY KEY, execution_id TEXT, at_ms INTEGER, reasoning_content TEXT, tool_calls_json TEXT, response_text TEXT, truncated INTEGER NOT NULL DEFAULT 0)");
    return db;
  }
  const noReasoning = (): OpenSeekMessage[] => [...base(), call("c1", "write", { path: "a" }), ok("c1"), ...submit()];

  test("fills reasoning the store lacks, by tool call id and execution id; a pinned id is honoured; truncated rows are not used", () => {
    const w = world();
    const db = contentDb();
    const run = w.addRun("p", "j", "impl", "passed", noReasoning());
    const pinned = w.addRun("p", "k", "impl", "passed", noReasoning(), { env: { OSP_EXECUTION_ID: "ab:c:a:t" } });
    const cut = w.addRun("p", "l", "impl", "passed", noReasoning());
    const add = db.query("INSERT INTO captured_turns VALUES (?, ?, 1, ?, ?, NULL, ?)");
    add.run("r1", `openseek:${run}`, "from osp", JSON.stringify([{ id: "c1" }]), 0);
    add.run("r2", "ab:c:a:t", "pinned reasoning", JSON.stringify([{ id: "c1" }]), 0);
    add.run("r3", `openseek:${pinned}`, "wrong execution", JSON.stringify([{ id: "c1" }]), 0);
    add.run("r4", `openseek:${cut}`, "cut off", JSON.stringify([{ id: "c1" }]), 1);
    const rows = w.build(["p"], { content: db }).rows.sft.train;
    const reasoning = (job: string) => ((rows.find((r) => r.job_id === job)?.messages as Array<{ reasoning_content?: string }>)[2])?.reasoning_content;
    expect(reasoning("j")).toBe("from osp");
    expect(reasoning("k")).toBe("pinned reasoning");
    expect(reasoning("l")).toBeUndefined();
  });

  test("two turns with the same text each get their own reasoning; a truncated capture keeps its place", () => {
    const say = (t: string): OpenSeekMessage => ({ role: "assistant", content: [{ type: "text", text: t }] });
    const w = world();
    const db = contentDb();
    const run = w.addRun("p", "j", "impl", "passed", [...base(), say("again"), text("user", NUDGE), say("again"), text("user", NUDGE), say("again"), ...submit()]);
    const add = db.query("INSERT INTO captured_turns VALUES (?, ?, ?, ?, NULL, 'again', ?)");
    add.run("r1", `openseek:${run}`, 1, "first", 0);
    add.run("r2", `openseek:${run}`, 2, "second", 1);
    add.run("r3", `openseek:${run}`, 3, "third", 0);
    const f = w.build(["p"], { content: db }).rows.grpo.train;
    expect(f).toHaveLength(1);
    const messages = alignReasoning(JSON.parse(w.agents.getRun(run)?.messages_json ?? "[]"), db.query("SELECT reasoning_content, tool_calls_json, response_text, truncated FROM captured_turns ORDER BY at_ms").all() as CapturedTurn[]);
    expect([...messages.values()]).toEqual(["first", "third"]);
  });

  test("the stored reasoning wins, and no content store is not an error", () => {
    const w = world();
    const db = contentDb();
    const run = w.addRun("p", "j", "impl", "passed", golden());
    db.query("INSERT INTO captured_turns VALUES ('r', ?, 1, 'other', ?, NULL, 0)").run(`openseek:${run}`, JSON.stringify([{ id: "c1" }]));
    expect((sft(w.build(["p"], { content: db }))[0]?.messages as Array<{ reasoning_content?: string }>)[2]?.reasoning_content).toBe("thinking");
    expect((sft(w.build())[0]?.messages as Array<{ reasoning_content?: string }>)[2]?.reasoning_content).toBe("thinking");
  });
});

describe("redaction", () => {
  test("secrets go, paths and neighbouring words stay, and JSON arguments stay parseable", () => {
    expect(redactString("key sk-proj-1234567890abcdefghij12345 and ghp_1234567890abcdefghijklmnopqrstuvwx")).toEqual({ text: "key [REDACTED:API_KEY] and [REDACTED:GITHUB_TOKEN]", count: 2 });
    expect(redactString("/Users/dev/ws/risk-assessment-long-directory-name/a.ts").count).toBe(0);
    const args = JSON.stringify({ command: "token: abcdefghijklmnop" });
    const out = redactString(args);
    expect(out.count).toBe(1);
    expect(JSON.parse(out.text)).toEqual({ command: "token: [REDACTED:SECRET]" });
  });

  test("mirrors osp: every secret shape goes, with osp's labels", () => {
    for (const [secret, label] of [
      ["sk-proj-1234567890abcdefghij12345", "API_KEY"],
      ["AIzaSyA1234567890abcdefghijklmnopqrstuv", "GOOGLE_KEY"],
      ["ghp_1234567890abcdefghijklmnopqrstuvwx", "GITHUB_TOKEN"],
      ["github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz", "GITHUB_TOKEN"],
      ["xoxb-1234567890-abcdefghij", "SLACK_TOKEN"],
      ["AKIAIOSFODNN7EXAMPLE", "AWS_KEY"],
      ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "JWT"],
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", "PRIVATE_KEY"],
    ] as const) {
      expect(redactString(`x ${secret} y`)).toEqual({ text: `x [REDACTED:${label}] y`, count: 1 });
    }
    expect(redactString("postgres://admin:hunter2@db.internal/app")).toEqual({ text: "postgres://[REDACTED:URL_AUTH]@db.internal/app", count: 1 });
  });

  test.each([
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "SECRET_KEY=abcdefgh12345678",
    "password=hunter2hunter",
    "access_token: abcdefghijklmnop",
    "Authorization: Bearer abcdefghijklmnop1234",
    "api-key = 'abcdefgh1234'",
    'api_key":"abcdefghijklmnop1234',
    String.raw`{\"password\":\"p@ss-w0rd-long\"}`,
  ])("named secret: %s", (line) => {
    const out = redactString(line);
    expect(out.count).toBe(1);
    expect(out.text).toContain("[REDACTED:SECRET]");
    for (const piece of ["wJalrXUtn", "abcdefgh1234", "hunter2", "abcdefghijkl", "p@ss"]) expect(out.text).not.toContain(piece);
  });

  test.each([
    "/Users/dev/ws/acmebot.ai/hosting/src/app/tools/bmi/page.tsx",
    "write to hosting/src/app/tools/bmi/page.tsx",
    "token: /Users/dev/ws/acmebot.ai/hosting/x.ts",
    "password = ./relative/path/file",
    "secret: ../up/one/level.txt",
    "token: ~/home/file.txt",
    "const max_tokens = 123456789012",
    "max_tokens: 123456789012",
    "function getToken() { return 1 }",
    "const token = getToken()",
    "tokens = tokenizer.encode(text)",
    "secret: string",
    "cd /tmp/risk-long-directory-name-with-many-parts/src",
  ])("not a secret: %s", (line) => {
    expect(redactString(line)).toEqual({ text: line, count: 0 });
  });

  test("applied to every row", () => {
    const w = world();
    w.addRun("p", "j", "impl", "passed", [...base("use sk-proj-1234567890abcdefghij12345"), ...submit()]);
    const b = w.build();
    expect(JSON.stringify(b.rows)).not.toContain("sk-proj-1234567890");
    expect(b.manifest.redactions).toBeGreaterThan(0);
  });
});

describe("command", () => {
  let quiet: Array<ReturnType<typeof spyOn>> = [];
  beforeEach(() => {
    quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
  });
  afterEach(() => {
    for (const spy of quiet) spy.mockRestore();
  });

  const run = async (w: ReturnType<typeof world>, over: Partial<Parameters<typeof runDatasetCommand>[2]>) => runDatasetCommand(w.ledger, w.agents, { pipeline: "p", format: "all", output: mkdtempSync(join(tmpdir(), "ds-")), holdoutRatio: undefined, seed: undefined, contentDb: undefined, ...over });

  test("writes each format's two files and the manifest with the §4.3 shortfall", async () => {
    const w = world();
    w.addRun("p", "j", "impl", "passed", golden());
    const output = mkdtempSync(join(tmpdir(), "ds-"));
    expect(await run(w, { output })).toBe(0);
    for (const f of ["sft", "dpo", "grpo"]) for (const s of ["train", "holdout"]) expect(readFileSync(join(output, f, `${s}.jsonl`), "utf8")).toBeDefined();
    const manifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
    expect(manifest.thresholds.map((t: { required: number }) => t.required)).toEqual([400, 1500, 200, 80, 80]);
    expect(manifest.thresholds[0]).toMatchObject({ met: false });
  });

  test("`fleet dataset` is dispatched by the CLI, with its flags read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ds-cli-"));
    const fleetDb = join(dir, "fleet.sqlite");
    const agentDb = join(dir, "agent.sqlite");
    const ledger = new FleetLedger(fleetDb);
    const agents = new AgentStore(agentDb);
    ledger.seedJobs("p-a", [{ id: "j" }]);
    const run = agents.createRun({ cwd: "/repo", prompt: "do it" });
    agents.updateRun(run.id, { status: "completed", messages_json: JSON.stringify(golden()), result_json: JSON.stringify({ status: "done", summary: "s" }) });
    const id = ledger.addStageRun({ pipeline: "p-a", job_id: "j", stage: "impl", attempt: 0, run_id: run.id, status: "dispatched", started_at: 1 });
    ledger.finishStageRun(id, { status: "passed", summary: "s", gate_output: "ok" }, 2);
    ledger.close();
    agents.close();
    const saved = [process.env.OPENSEEK_FLEET_DB, process.env.OPENSEEK_AGENT_DB];
    process.env.OPENSEEK_FLEET_DB = fleetDb;
    process.env.OPENSEEK_AGENT_DB = agentDb;
    try {
      const output = join(dir, "out");
      expect(await runFleetCli(["dataset", "p", "--format", "sft", "--output", output, "--holdout-ratio", "0", "--seed", "7"])).toBe(0);
      const manifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
      expect(manifest).toMatchObject({ pipelines: ["p-a"], seed: "7", holdout_ratio: 0 });
      expect(readFileSync(join(output, "sft", "train.jsonl"), "utf8").split("\n").filter(Boolean)).toHaveLength(1);
      expect(await runFleetCli(["dataset", "--format", "sft", "--output", output])).toBe(2);
    } finally {
      if (saved[0] === undefined) delete process.env.OPENSEEK_FLEET_DB;
      else process.env.OPENSEEK_FLEET_DB = saved[0];
      if (saved[1] === undefined) delete process.env.OPENSEEK_AGENT_DB;
      else process.env.OPENSEEK_AGENT_DB = saved[1];
    }
  });

  test("bad arguments and unknown pipelines exit 2; a missing content store only adds a note", async () => {
    const w = world();
    w.addRun("p", "j", "impl", "passed", golden());
    expect(await run(w, { format: "csv" })).toBe(2);
    expect(await run(w, { output: undefined })).toBe(2);
    expect(await run(w, { holdoutRatio: "2" })).toBe(2);
    expect(await run(w, { pipeline: "nope" })).toBe(2);
    const output = mkdtempSync(join(tmpdir(), "ds-"));
    expect(await run(w, { output, contentDb: join(output, "missing.sqlite") })).toBe(0);
    expect(JSON.parse(readFileSync(join(output, "manifest.json"), "utf8")).notes[0]).toContain("could not be read");
  });
});
