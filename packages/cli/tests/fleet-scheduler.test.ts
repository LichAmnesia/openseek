import { STALL_TOOL_MS } from "../src/agent/status.ts";
import { describe, expect, test } from "bun:test";
import { AgentStore, runPolicy } from "../src/agent/store.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { render, validatePipeline } from "../src/fleet/pipeline.ts";
import { samePolicy, threadTokens } from "../src/fleet/run-rules.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const job = (h: Harness, id: string) => h.ledger.job("t", id);

describe("fleet scheduler", () => {
  test("happy path: build (gate) → independent QA → done, within seats", async () => {
    const h = harness(pipeline({ seats: 1 }));
    await h.tick();
    expect(h.launched.length).toBe(1);
    expect(h.launched[0]?.prompt).toContain("build a (Alpha)");
    expect(h.launched[0]?.name).toBe("t:a:build");
    h.finish("a", { summary: "built" });
    await h.tick(); // gate passes → advance; QA dispatched (QA first priority)
    expect(h.gates).toEqual(["test-a"]);
    expect(job(h, "a")?.stage_index).toBe(1);
    const qa = h.launched.at(-1);
    expect(qa?.prompt).toContain("check a: built");
    expect(qa?.prompt).toContain("independent QA");
    expect(qa?.id).not.toBe(h.launched[0]?.id);
    h.finish("a", { summary: "looks good" });
    await h.tick();
    expect(job(h, "a")?.status).toBe("done");
    expect(h.sched.finished()).toBe(false); // b still to go
  });

  test("gate failure feeds output back to the same worker, then passes", async () => {
    const h = harness();
    await h.tick();
    h.gateResults.push({ ok: false, code: 1, output: "1 test failed: x.test", timedOut: false });
    h.finish("a", {});
    await h.tick(); // gate fail → pending w/ note → re-dispatch carries
    const c = h.continued.find((x) => x.id === h.launched[0]?.id);
    expect(c?.text).toContain("1 test failed: x.test");
    expect(job(h, "a")?.attempts).toBe(1);
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.stage_index).toBe(1);
  });

  test("retries exhausted → gate_failed hold; root resume / skip", async () => {
    const h = harness(pipeline({ stages: [{ id: "build", prompt: "b", gate: "g", retries: 0 }, { id: "ship", prompt: "s" }] }));
    await h.tick();
    h.gateResults.push({ ok: false, code: 2, output: "boom", timedOut: false });
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.status).toBe("held");
    expect(job(h, "a")?.hold_kind).toBe("gate_failed");
    expect(h.holds).toContain("a:gate_failed");
    h.ledger.addAction("t", "skip", "a", "fixed by hand");
    await h.tick();
    expect(job(h, "a")?.stage_index).toBe(1);
    expect(["pending", "running"]).toContain(job(h, "a")?.status as string);
  });

  test("blocked worker holds with its words; resume sends the note", async () => {
    const h = harness();
    await h.tick();
    h.finish("a", { status: "blocked", summary: "need API key", details: "no .env" });
    await h.tick();
    expect(job(h, "a")?.hold_kind).toBe("blocked");
    expect(job(h, "a")?.hold_reason).toContain("no .env");
    h.ledger.addAction("t", "resume", "a", "key is in ~/.secrets");
    await h.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(h.continued.at(-1)?.text).toContain("key is in ~/.secrets");
  });

  test("QA failure repairs via the impl worker, second failure holds product_fail", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    await h.tick();
    const impl = h.launched[0]?.id;
    h.finish("a", {});
    await h.tick();
    h.finish("a", { status: "failed", summary: "button broken", details: "click does nothing" });
    await h.tick(); // repair → back to build on impl worker
    expect(job(h, "a")?.stage_index).toBe(0);
    expect(h.continued.at(-1)?.id).toBe(impl);
    expect(h.continued.at(-1)?.text).toContain("click does nothing");
    h.finish("a", {});
    await h.tick();
    h.finish("a", { status: "failed", summary: "still broken" });
    await h.tick();
    expect(job(h, "a")?.hold_kind).toBe("product_fail");
  });

  test("failed run (non-provider) retries with a fresh worker", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    await h.tick();
    h.agents.updateRun(h.run("a"), { status: "failed", error: "other: tool crashed" });
    await h.tick();
    expect(h.launched.length).toBe(2);
    expect(h.launched[1]?.prompt).toContain("tool crashed");
    expect(job(h, "a")?.attempts).toBe(1);
  });

  test("provider failure: no attempt spent, cooldown, then the same thread continues", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    await h.tick();
    const impl = h.run("a");
    h.finish("a", "failed"); // error "provider: 503"
    await h.tick();
    expect(job(h, "a")?.status).toBe("pending");
    expect(job(h, "a")?.attempts).toBe(0);
    expect(job(h, "a")?.outages).toBe(1);
    expect(h.launched.length).toBe(1); // cooling down
    h.clock += 61_000;
    await h.tick();
    expect(h.launched.length).toBe(1);
    expect(h.continued.at(-1)?.id).toBe(impl);
    expect(h.continued.at(-1)?.text).toContain("provider outage");
  });

  test("a run-budget timeout spends an attempt on a fresh worker; request timeouts and queue exhaustion stay provider-class", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    await h.tick();
    h.agents.updateRun(h.run("a"), { status: "failed", error: "timeout: run budget of 30m exhausted (in tool bash; 2m of model wait excluded above the 5s per-request baseline)" });
    await h.tick();
    expect(job(h, "a")?.attempts).toBe(1);
    expect(job(h, "a")?.outages).toBe(0);
    expect(h.launched.length).toBe(2);
    expect(h.launched[1]?.prompt).toContain("run budget of 30m");
    for (const [i, error] of ["timeout: request timed out after 300s", "provider: model queue exhausted the run: 90m wall-clock cap reached with 80m waiting on the model (in step 3)"].entries()) {
      h.agents.updateRun(h.run("a"), { status: "failed", error });
      await h.tick();
      expect(job(h, "a")?.attempts).toBe(1);
      expect(job(h, "a")?.outages).toBe(i + 1);
      h.clock += 61_000;
      await h.tick();
    }
    expect(h.ledger.events("t", "a", 50).filter((e) => e.kind === "provider-interrupted").length).toBe(2);
  });

  test("P10: a run stuck in a tool is killed and retried; a run with no active tool is left alone", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }, { id: "b" }], seats: 2 }));
    await h.tick();
    const old = h.clock - STALL_TOOL_MS - 60_000;
    h.agents.updateRun(h.run("a"), { active_tool: "bash", last_event_at: old });
    h.agents.updateRun(h.run("b"), { active_tool: null, last_event_at: old });
    const stuckRun = h.run("a");
    const queuedRun = h.run("b");
    await h.tick();
    expect(h.agents.getRun(stuckRun)?.status).toBe("failed");
    expect(h.agents.getRun(stuckRun)?.error).toContain("stalled: tool bash made no progress");
    expect(job(h, "a")?.attempts).toBe(1);
    expect(job(h, "a")?.status).not.toBe("held");
    expect(h.ledger.events("t", "a", 50).some((e) => e.kind === "run-stalled")).toBe(true);
    expect(h.agents.getRun(queuedRun)?.status).toBe("running");
  });

  test("P10: a tool active for less than the stall limit is left alone", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }] }));
    await h.tick();
    h.agents.updateRun(h.run("a"), { active_tool: "bash", last_event_at: h.clock - STALL_TOOL_MS + 60_000 });
    await h.tick();
    expect(h.agents.getRun(h.run("a"))?.status).toBe("running");
  });

  test("restart: a new scheduler on the same ledger + agents picks up running work", async () => {
    const ledger = new FleetLedger(":memory:");
    const agents = new AgentStore(":memory:");
    const h1 = harness(pipeline({ jobs: [{ id: "a" }] }), ledger, agents);
    await h1.tick();
    h1.finish("a", {});
    const h2 = harness(pipeline({ jobs: [{ id: "a" }] }), ledger, agents);
    await h2.tick();
    expect(job(h2, "a")?.stage_index).toBe(1);
    expect(h2.gates).toEqual(["test-a"]);
  });

  test("provider outage pauses dispatch, recovery resumes", async () => {
    const h = harness(pipeline({ seats: 3, jobs: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }] }));
    await h.tick();
    for (const j of ["a", "b", "c"]) backoff(h, j);
    await h.tick();
    expect(h.sched.paused).toBe(true);
    for (const j of ["a", "b", "c"]) h.agents.updateRun(h.run(j), { flags: "" });
    h.finish("a", {});
    await h.tick();
    expect(h.sched.paused).toBe(true); // half-open only after the backoff
    h.clock += 61_000;
    await h.tick();
    expect(h.sched.paused).toBe(false);
  });

  test("a recovered run with a stale retrying flag does not hold the breaker open", async () => {
    // A/B 2026-11-05: three runs timed out at once, recovered and kept calling
    // tools, but the old worker only cleared flags=retrying at turn end — the
    // fleet sat PAUSED for 11 min with a seat idle.
    const h = harness(pipeline({ seats: 3, jobs: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }] }));
    await h.tick();
    for (const j of ["a", "b", "c"]) backoff(h, j);
    await h.tick();
    expect(h.sched.paused).toBe(true);
    for (const j of ["a", "b", "c"]) h.agents.appendEvent(h.run(j), "tool-call", { name: "read" }, h.clock); // flag left set
    h.clock += 61_000;
    await h.tick();
    expect(h.sched.paused).toBe(false);
  });

  test("per-stage policy: qa runs with sandbox off, other stages keep the pipeline policy; a policy stage starts fresh", async () => {
    // A/B 2026-11-05: Chrome helpers abort inside the worker Seatbelt sandbox (even an allow-all
    // profile), so the QA stage needs sandbox off while build stages stay sandboxed.
    const h = harness(
      pipeline({
        seats: 1,
        jobs: [{ id: "a" }],
        policy: { denyCommands: ["docker *"] },
        stages: [
          { id: "spec", prompt: "s" },
          { id: "build", prompt: "b", policy: { denyCommands: ["make deploy"] } },
          { id: "qa", prompt: "q", role: "qa", policy: { sandbox: "off" } },
        ],
      }),
    );
    const pol = (j: string) => runPolicy(h.agents.getRun(h.run(j)) ?? { policy_json: "{}" });
    await h.tick();
    expect(pol("a")).toEqual({ denyCommands: ["docker *"], enableRules: ["no-delete"] });
    h.finish("a", {});
    await h.tick(); // build has its own policy → fresh worker, not carried
    expect(h.continued.length).toBe(0);
    expect(h.launched.length).toBe(2);
    expect(pol("a").denyCommands).toEqual(["docker *", "make deploy"]);
    expect(pol("a").sandbox).toBeUndefined();
    h.finish("a", {});
    await h.tick();
    expect(pol("a")).toMatchObject({ sandbox: "off", enableRules: ["no-delete"], denyCommands: ["docker *"] });
    expect(() => validatePipeline({ name: "ok", cwd: "/", stages: [{ id: "s", prompt: "p", policy: { sandbox: "nah" as "off" } }], jobs: [] }, "/")).toThrow(/stage s: policy.sandbox/);
  });

  test("provider failures in a burst open the breaker even with no run in backoff", async () => {
    const h = harness(pipeline({ seats: 3, jobs: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }] }));
    await h.tick();
    for (const j of ["a", "b", "c"]) h.finish(j, "failed");
    await h.tick();
    expect(h.sched.paused).toBe(true);
    expect(h.ledger.jobs("t").filter((j) => j.status === "held")).toEqual([]);
  });

  test("context overflow on a carried thread → fresh worker with a hand-off, no attempt spent", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "spec", prompt: "s" }, { id: "client", prompt: "c {{job.id}}" }] }));
    await h.tick();
    h.finish("a", { summary: "spec written" });
    await h.tick(); // client carried on the same thread
    expect(h.continued.length).toBe(1);
    h.agents.updateRun(h.run("a"), { status: "failed", error: "other: This model's maximum context length is 262144 tokens. However, your prompt contains at least 262145 input tokens." });
    await h.tick();
    expect(job(h, "a")?.attempts).toBe(0);
    const fresh = h.launched.at(-1);
    expect(h.launched.length).toBe(2);
    expect(fresh?.prompt).toContain("previous session that is now closed");
    expect(fresh?.prompt).toContain("spec written");
    expect(fresh?.prompt).toContain("ran out of model context");
    // The fresh run overflowing too is a real failure: counts an attempt.
    h.agents.updateRun(h.run("a"), { status: "failed", error: "other: maximum context length is 262144 tokens" });
    await h.tick();
    expect(job(h, "a")?.attempts).toBe(1);
  });

  test("maxCarryTokens: an oversized thread is not carried; the next stage starts fresh with a hand-off", async () => {
    const h = harness(pipeline({ seats: 1, maxCarryTokens: 1000, jobs: [{ id: "a" }], stages: [{ id: "spec", prompt: "s" }, { id: "client", prompt: "c" }] }));
    await h.tick();
    h.agents.updateRun(h.run("a"), { messages_json: JSON.stringify([{ role: "user", content: "x".repeat(6000) }]) });
    h.finish("a", { summary: "big spec" });
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(h.launched.at(-1)?.prompt).toContain("Last stage summary: big spec");
    expect(h.ledger.events("t", "a").some((e) => e.kind === "carry-budget")).toBe(true);
  });

  test("R-3: the carry budget uses the provider's prompt tokens when the run has them", async () => {
    const stages = [{ id: "spec", prompt: "s" }, { id: "client", prompt: "c" }];
    // The estimate alone (2000 tokens) would refuse this carry; the provider says 500.
    const small = harness(pipeline({ seats: 1, maxCarryTokens: 1000, jobs: [{ id: "a" }], stages }));
    await small.tick();
    small.agents.updateRun(small.run("a"), { messages_json: "x".repeat(6000), last_prompt_tokens: 500 });
    small.finish("a", {});
    await small.tick();
    expect(small.continued.length).toBe(1);
    // The estimate alone (10 tokens) would allow this carry; the provider says 5000.
    const big = harness(pipeline({ seats: 1, maxCarryTokens: 1000, jobs: [{ id: "a" }], stages }));
    await big.tick();
    big.agents.updateRun(big.run("a"), { messages_json: "x".repeat(30), last_prompt_tokens: 5000 });
    big.finish("a", {});
    await big.tick();
    expect(big.continued.length).toBe(0);
    expect(big.ledger.events("t", "a").find((e) => e.kind === "carry-budget")?.data_json).toContain('"estTokens":5000');
    expect(threadTokens({ last_prompt_tokens: null, messages_json: "x".repeat(30) })).toBe(10);
    expect(threadTokens({ last_prompt_tokens: 0, messages_json: "x".repeat(30) })).toBe(10);
    expect(threadTokens({ last_prompt_tokens: 7, messages_json: "x".repeat(30) })).toBe(7);
  });

  test("R-4: after a reload changes the policy, the next stage gets a new worker with the new policy and a hand-off", async () => {
    const stages = [{ id: "spec", prompt: "s" }, { id: "client", prompt: "c" }, { id: "page", prompt: "p" }];
    const base = { seats: 1, jobs: [{ id: "a" }], stages };
    const h = harness(pipeline(base), undefined, undefined, { reload: async () => pipeline({ ...base, policy: { denyCommands: ["docker *"] } }) });
    await h.tick();
    const old = h.run("a");
    h.ledger.addAction("t", "reload", null, null);
    h.finish("a", { summary: "spec written" });
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(h.run("a")).not.toBe(old);
    expect(runPolicy(h.agents.getRun(h.run("a")) ?? { policy_json: "{}" }).denyCommands).toEqual(["docker *"]);
    expect(h.launched.at(-1)?.prompt).toContain("previous session that is now closed");
    expect(h.launched.at(-1)?.prompt).toContain("spec written");
    expect(h.ledger.events("t", "a").find((e) => e.kind === "carry-policy")?.data_json).toContain(old);
    // The new thread matches now: it carries normally, also with the same policy written in another order.
    h.finish("a", {});
    await h.tick();
    expect(h.continued.length).toBe(1);
    expect(samePolicy({ denyCommands: ["a", "b"], enableRules: ["x"] }, { enableRules: ["x"], denyCommands: ["b", "a"], sandbox: "auto" })).toBe(true);
    expect(samePolicy({ sandbox: "off" }, {})).toBe(false);
  });

  test("R-4: a thread from a stage with its own policy does not carry into a stage without one", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "x", prompt: "x", policy: { sandbox: "off" } }, { id: "y", prompt: "y" }] }));
    await h.tick();
    h.finish("a", {});
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(runPolicy(h.agents.getRun(h.run("a")) ?? { policy_json: "{}" }).sandbox).toBeUndefined();
  });

  test("R-4: a reload between integrator attempts starts a new integrator instead of continuing the old policy", async () => {
    const stages = [{ id: "I", prompt: "i", batch: { min: 1 }, gate: "g" }];
    const base = { seats: 1, jobs: [{ id: "a" }], stages };
    const h = harness(pipeline(base), undefined, undefined, { reload: async () => pipeline({ ...base, policy: { denyCommands: ["docker *"] } }) });
    await h.tick();
    const b = h.ledger.activeBatch("t");
    h.ledger.addAction("t", "reload", null, null);
    h.agents.updateRun(b?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "s" }) });
    h.gateResults.push({ ok: false, code: 1, output: "nope", timedOut: false });
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(h.ledger.activeBatch("t")?.run_id).not.toBe(b?.run_id);
  });

  test("F-7: stuck → one fresh retry told what it got stuck on (attempt spent); stuck again → hold stuck", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    await h.tick();
    const reason = "same denial 3 times: rule no-delete on rm build/";
    h.agents.updateRun(h.run("a"), { status: "failed", error: `stuck: ${reason}` });
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(h.launched.length).toBe(2);
    expect(h.launched[1]?.prompt).toContain(reason);
    expect(h.launched[1]?.prompt).toContain("Do not repeat");
    expect(job(h, "a")?.attempts).toBe(1);
    expect(job(h, "a")?.outages).toBe(0);
    h.agents.updateRun(h.run("a"), { status: "failed", error: "stuck: same tool error 4 times: bash" });
    await h.tick();
    expect(job(h, "a")?.status).toBe("held");
    expect(job(h, "a")?.hold_kind).toBe("stuck");
    expect(job(h, "a")?.hold_reason).toContain("same tool error 4 times");
    expect(h.launched.length).toBe(2);
    expect(h.holds).toContain("a:stuck");
    const evs = h.ledger.events("t", "a", 50).filter((e) => e.kind === "stuck").map((e) => JSON.parse(e.data_json).repeat);
    expect(evs).toEqual([true, false]); // newest first
    // Root retry gets a fresh worker.
    h.ledger.addAction("t", "retry", "a", "try the other API");
    await h.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(h.launched.at(-1)?.prompt).toContain("try the other API");
  });

  test("F-7: stuck with no retries left holds stuck at once; a different failure in between starts the count over", async () => {
    const none = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "b", prompt: "b", retries: 0 }] }));
    await none.tick();
    none.agents.updateRun(none.run("a"), { status: "failed", error: "stuck: x" });
    await none.tick();
    expect(job(none, "a")?.hold_kind).toBe("stuck");

    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "b", prompt: "b", retries: 5 }] }));
    await h.tick();
    h.agents.updateRun(h.run("a"), { status: "failed", error: "stuck: x" });
    await h.tick();
    h.agents.updateRun(h.run("a"), { status: "failed", error: "other: tool crashed" });
    await h.tick();
    h.agents.updateRun(h.run("a"), { status: "failed", error: "stuck: y" });
    await h.tick();
    expect(job(h, "a")?.status).toBe("running");
    expect(h.launched.at(-1)?.prompt).toContain("stuck: y");
  });

  test("QA repair into a context:fresh stage still carries the QA report", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "client", prompt: "c", context: "fresh" }, { id: "qa", prompt: "q", role: "qa", repair: "client" }] }));
    await h.tick();
    h.finish("a", {});
    await h.tick();
    h.finish("a", { status: "failed", summary: "copy dead", details: "no clipboard write" });
    await h.tick();
    expect(h.launched.at(-1)?.prompt).toContain("no clipboard write");
  });

  test("gateTimeoutMin overrides the default gate timeout", async () => {
    const seen: number[] = [];
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "build", prompt: "b", gate: "g", gateTimeoutMin: 45 }] }), undefined, undefined, {
      runGate: async (_c, _cwd, _env, t) => {
        seen.push(t);
        return { ok: true, code: 0, output: "", timedOut: false };
      },
    });
    await h.tick();
    h.finish("a", {});
    await h.tick();
    expect(seen).toEqual([45 * 60_000]);
  });

  test("reload seeds new jobs; pause blocks dispatch", async () => {
    const h = harness();
    h.ledger.addAction("t", "pause", null, null);
    await h.tick();
    expect(h.launched.length).toBe(0);
    h.ledger.addAction("t", "unpause", null, null);
    h.ledger.addAction("t", "reload", null, null);
    await h.tick();
    expect(h.ledger.jobs("t").map((j) => j.job_id)).toEqual(["a", "b", "c"]);
    expect(h.launched.length).toBe(2);
  });
});

describe("pipeline", () => {
  test("validation rejects bad shapes", () => {
    expect(() => validatePipeline({ name: "Bad Name", cwd: "/", stages: [{ id: "s", prompt: "p" }], jobs: [] }, "/")).toThrow();
    expect(() => validatePipeline({ name: "ok", cwd: "/", stages: [{ id: "s", prompt: "p", repair: "nope" }], jobs: [] }, "/")).toThrow(/repair/);
    expect(() => validatePipeline({ name: "ok", cwd: "/", stages: [{ id: "s", prompt: "p" }], jobs: [{ id: "x" }, { id: "x" }] }, "/")).toThrow(/duplicate/);
  });

  test("render fills placeholders", () => {
    expect(render("{{pipeline.name}}/{{job.id}}/{{stage.id}} {{job.n}} {{prev.summary}}{{job.missing}}", { pipeline: "p", job: { id: "j", n: 3 }, stage: "s", prevSummary: "ok" })).toBe("p/j/s 3 ok");
  });
});

/** Put a job's current run into provider backoff the way the worker does. */
function backoff(h: Harness, j: string): void {
  h.agents.updateRun(h.run(j), { flags: "retrying" });
  h.agents.appendEvent(h.run(j), "retry", { attempt: 1, kind: "timeout", waitMs: 20_000 }, h.clock);
}
