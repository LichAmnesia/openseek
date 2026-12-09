// Review stages (FLEET.md §8): per-stage model, structured findings, repair sheets, read-only reviewers.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerModelConfig } from "../src/agent-cli.ts";
import { buildSandboxSpec, sandboxProfile } from "../src/agent/sandbox.ts";
import { AgentStore } from "../src/agent/store.ts";
import { runWorker } from "../src/agent/worker.ts";
import { toolCallChunks } from "../../session/src/mock-provider.ts";
import { createPathPolicy } from "@openseek/session";
import { getProvider } from "@openseek/provider";
import { scriptedProvider, stubTool, workerDeps } from "./worker-harness.ts";
import { runPolicy } from "../src/agent/store.ts";
import { createSubmitResultTool, type ReviewFinding, type ResultSlot } from "../src/agent/submit-result.ts";
import { type PipelineDef, type StageDef, validatePipeline } from "../src/fleet/pipeline.ts";
import { buildReport, formatReport, parseSince } from "../src/fleet/report.ts";
import { blockingFindings, repairSheet } from "../src/fleet/review.ts";
import { harness, pipeline } from "./fleet-harness.ts";

const finding = (severity: ReviewFinding["severity"], where = "src/a.ts"): ReviewFinding => ({ where, severity, quote: "1 gal = 4 L", problem: `${severity} constant`, evidence: "NIST: 3.785 L", suggested_fix: "use 3.785" });
const stages = (review: Partial<StageDef> = {}): StageDef[] => [
  { id: "write", prompt: "write {{job.id}}" },
  { id: "check", prompt: "review {{job.id}}", review: {}, repair: "write", provider: "openai", model: "gpt-x", ...review },
];
const reviewPipeline = (over: Partial<StageDef> = {}, def: Partial<PipelineDef> = {}) => pipeline({ jobs: [{ id: "a" }], stages: stages(over), ...def });
const job = (h: ReturnType<typeof harness>, id = "a") => h.ledger.job("t", id);
const review = (h: ReturnType<typeof harness>, findings: unknown, extra = {}) => h.finish("a", { findings, ...extra } as never);

/** Write stage done, and the review dispatched. */
async function toReview(h: ReturnType<typeof harness>) {
  await h.tick();
  h.finish("a", { summary: "my private reasoning" });
  await h.tick();
  expect(job(h)?.stage_index).toBe(1);
}

describe("stage model", () => {
  test("a stage's provider and model reach its run; the next stage goes back to the pipeline's", async () => {
    const h = harness(reviewPipeline({}, { provider: "vllm", model: "local" }));
    await h.tick();
    expect(h.agents.getRun(h.run("a"))?.provider).toBe("vllm");
    expect(h.agents.getRun(h.run("a"))?.model).toBe("local");
    h.finish("a", {});
    await h.tick();
    expect(h.agents.getRun(h.run("a"))?.provider).toBe("openai");
    expect(h.agents.getRun(h.run("a"))?.model).toBe("gpt-x");
  });

  test("a provider without a model does not inherit the pipeline's model id", async () => {
    const h = harness(reviewPipeline({ model: undefined }, { provider: "vllm", model: "local" }));
    await toReview(h);
    expect(h.agents.getRun(h.run("a"))?.model ?? null).toBeNull();
  });

  test("a later impl stage does not carry on with a stage-model worker's thread", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }], stages: [{ id: "one", prompt: "x", model: "other" }, { id: "two", prompt: "y" }] }));
    await h.tick();
    const first = h.run("a");
    h.finish("a", {});
    await h.tick();
    expect(h.continued.length).toBe(0);
    expect(h.run("a")).not.toBe(first);
  });

  test("another provider's stage takes no KV budget or endpoint slot", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }, { id: "b" }], seats: 2, kvBudgetTokens: 100_000, maxEndpointWorkers: 2, endpoint: "http://x:1", stages: stages() }));
    await h.tick();
    h.agents.updateRun(h.run("b"), { last_prompt_tokens: 200_000 }); // Over budget: nothing on the server's model may start.
    h.finish("a", {});
    await h.tick();
    expect(job(h)?.stage_index).toBe(1);
    expect(job(h)?.status).toBe("running");
    const row = h.ledger.db.query("SELECT workers FROM endpoint_workers WHERE owner = 'fleet:t'").get() as { workers: number };
    expect(row.workers).toBe(1);
  });
});

describe("review outcome", () => {
  test("blocking findings send the job back with a sheet; the reviewer's prompt and the sheet stay separate", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    const prompt = h.launched.at(-1)?.prompt ?? "";
    expect(prompt).toContain("independent reviewer");
    expect(prompt).not.toContain("my private reasoning");
    review(h, [finding("wrong"), finding("minor", "src/style.ts")]);
    await h.tick();
    expect(job(h)?.stage_index).toBe(0);
    const note = h.continued.at(-1)?.text ?? "";
    expect(note).toContain("[wrong]");
    expect(note).toContain("NIST: 3.785 L");
    expect(note).not.toContain("src/style.ts");
  });

  test("the next review sees neither the earlier findings nor the writer's summary", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    review(h, [finding("wrong")]);
    await h.tick();
    h.finish("a", { summary: "fixed it, trust me" });
    await h.tick();
    expect(job(h)?.stage_index).toBe(1);
    const prompt = h.launched.at(-1)?.prompt ?? "";
    expect(prompt).not.toContain("NIST");
    expect(prompt).not.toContain("trust me");
    expect(h.agents.getRun(h.run("a"))?.messages_json ?? "").not.toContain("NIST");
  });

  test("only minor findings pass and are recorded", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    review(h, [finding("minor")]);
    await h.tick();
    expect(job(h)?.status).toBe("done");
    const e = h.ledger.events("t", "a", 50).find((x) => x.kind === "review-findings");
    expect(JSON.parse(e?.data_json ?? "{}")).toMatchObject({ round: 1, minor: 1, wrong: 0, blocking: 0 });
  });

  test("an empty list passes, and the stage's gate still runs", async () => {
    const h = harness(reviewPipeline({ gate: "check-it" }));
    await toReview(h);
    review(h, []);
    await h.tick();
    expect(h.gates).toContain("check-it");
    expect(job(h)?.status).toBe("done");
  });

  test("repairOn decides what blocks", async () => {
    const h = harness(reviewPipeline({ review: { repairOn: ["wrong"] } }));
    await toReview(h);
    review(h, [finding("misleading")]);
    await h.tick();
    expect(job(h)?.status).toBe("done");
  });

  test("blocking findings left after repairRounds hold the job, and accept moves it on", async () => {
    const h = harness(reviewPipeline({ repairRounds: 2 }));
    await toReview(h);
    for (const round of [1, 2]) {
      review(h, [finding("wrong")]);
      await h.tick();
      expect(job(h)?.stage_index).toBe(0);
      h.finish("a", {});
      await h.tick();
      expect(h.ledger.events("t", "a", 50).filter((e) => e.kind === "repair").length).toBe(round);
    }
    review(h, [finding("wrong")]);
    await h.tick();
    expect(job(h)?.status).toBe("held");
    expect(job(h)?.hold_kind).toBe("product_fail");
    expect(job(h)?.hold_reason).toContain("[wrong]");
    h.ledger.addAction("t", "accept", "a", null);
    await h.tick();
    expect(job(h)?.status).toBe("done");
  });

  test("default is two repairs, then hold; no repair target holds at once", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    for (let i = 0; i < 2; i++) {
      review(h, [finding("wrong")]);
      await h.tick();
      h.finish("a", {});
      await h.tick();
    }
    review(h, [finding("wrong")]);
    await h.tick();
    expect(job(h)?.status).toBe("held");

    const direct = harness(pipeline({ jobs: [{ id: "a" }], stages: [{ id: "check", prompt: "r", review: {} }] }));
    await direct.tick();
    review(direct, [finding("wrong")]);
    await direct.tick();
    expect(job(direct)?.status).toBe("held");
  });

  test("a review's repairs do not use up a QA stage's", async () => {
    const h = harness(pipeline({ jobs: [{ id: "a" }], stages: [{ id: "write", prompt: "w" }, { id: "qa", prompt: "q", role: "qa", repair: "write" }, { id: "check", prompt: "r", review: {}, repair: "write" }] }));
    await h.tick();
    h.finish("a", {});
    await h.tick();
    h.finish("a", {});
    await h.tick();
    review(h, [finding("wrong")]);
    await h.tick();
    expect(job(h)?.repairs).toBe(0);
    h.finish("a", {});
    await h.tick();
    h.finish("a", { status: "failed", summary: "qa broke", details: "boom" });
    await h.tick();
    expect(job(h)?.stage_index).toBe(0);
    expect(job(h)?.status).not.toBe("held");
  });

  test("a reviewer that gives up, or ends without findings, retries instead of sending the writer back", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    const first = h.run("a");
    h.finish("a", { status: "failed", summary: "could not read" });
    await h.tick();
    expect(job(h)?.stage_index).toBe(1);
    expect(job(h)?.attempts).toBe(1);
    expect(h.run("a")).not.toBe(first);
    h.finish("a", {});
    await h.tick();
    expect(job(h)?.stage_index).toBe(1);
    expect(job(h)?.attempts).toBe(2);
  });

  test("the report shows findings by round", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    review(h, [finding("wrong"), finding("minor")]);
    await h.tick();
    h.finish("a", {});
    await h.tick();
    review(h, [finding("minor")]);
    await h.tick();
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    if (!r) throw new Error("no report");
    expect(r.reviews).toEqual([
      { stage: "check", round: 1, reviews: 1, wrong: 1, misleading: 0, minor: 1, blocking: 1 },
      { stage: "check", round: 2, reviews: 1, wrong: 0, misleading: 0, minor: 1, blocking: 0 },
    ]);
    expect(formatReport(r)).toContain("round 1");
  });
});

describe("read-only reviewer", () => {
  test("a review run has an empty write scope and must deliver findings, unless writePaths says otherwise", async () => {
    const h = harness(reviewPipeline());
    await toReview(h);
    const policy = runPolicy(h.agents.getRun(h.run("a")) as never);
    expect(policy.writePaths).toEqual([]);
    expect(policy.findings).toBe(true);

    const own = harness(reviewPipeline({ writePaths: ["reports/{{job.id}}"] }));
    await toReview(own);
    expect(runPolicy(own.agents.getRun(own.run("a")) as never).writePaths).toEqual(["reports/a"]);
  });

  test("macOS profile with an empty write scope cannot write under cwd", () => {
    const spec = buildSandboxSpec({ cwd: "/repo", writeRoots: [], dbPath: "/db.sqlite", platform: "darwin", writePaths: [] });
    expect(spec.writeDirs).not.toContain("/repo");
    expect(sandboxProfile(spec)).not.toContain('"/repo"');
  });
});

describe("worker model config", () => {
  const config = { provider: "vllm", model: "local", apiKey: "LOCAL-KEY", baseURL: "http://10.0.0.1:8002/v1" };
  const row = (provider: string | null, model: string | null) => ({ provider, model });
  const env = { OPENAI_API_KEY: "OPENAI-KEY" };
  test("the configured provider keeps its key, base URL and model", () => {
    expect(workerModelConfig(row(null, null), config, env)).toMatchObject({ model: "local", apiKey: "LOCAL-KEY", baseURL: "http://10.0.0.1:8002/v1", own: true });
    expect(workerModelConfig(row("vllm", "other"), config, env)).toMatchObject({ model: "other", apiKey: "LOCAL-KEY", own: true });
  });
  test("another provider never gets the configured key or base URL", () => {
    const c = workerModelConfig(row("openai", "gpt-x"), config, env);
    expect(c).toMatchObject({ model: "gpt-x", apiKey: "OPENAI-KEY", own: false });
    expect(c.baseURL).toBeUndefined();
    expect(c.provider.id).toBe("openai");
  });
  test("another provider without a model uses its own default, and a missing key stays missing", () => {
    const c = workerModelConfig(row("openai", null), config, {});
    expect(c.model).toBe(getProvider("openai")?.defaultModel ?? "");
    expect(c.apiKey).toBeUndefined();
  });
});

describe("read-only policy", () => {
  const req = (name: string, input: unknown) => ({ id: "t", name, input, cwd: "/repo", mode: "yolo" as const });
  test("an empty write scope refuses file and shell writes under cwd, and reads still work", () => {
    const p = createPathPolicy("/repo", { writePaths: [] });
    const w = p(req("write", { path: "a.txt" }));
    expect(w.allow).toBe(false);
    expect(!w.allow && w.message).toContain("read-only");
    expect(p(req("bash", { command: "echo x > a.txt" })).allow).toBe(false);
    expect(p(req("read", { path: "a.txt" })).allow).toBe(true);
  });
});

describe("worker on a review run", () => {
  test("submit without findings comes back as an error and the run goes on until it delivers them", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp", prompt: "review", policy: { findings: true } });
    const f = finding("wrong");
    const provider = scriptedProvider([
      { chunks: toolCallChunks("submit_result", { status: "done", summary: "s" }, "s-1") },
      { chunks: toolCallChunks("submit_result", { status: "done", summary: "s", findings: [f] }, "s-2") },
    ]);
    expect(await runWorker(run.id, workerDeps(store, provider, { tools: new Map([["read", stubTool("read", () => ({ kind: "text", text: "x" }))]]) }))).toBe("completed");
    expect(provider.calls()).toBe(2);
    expect(JSON.parse(store.getRun(run.id)?.result_json ?? "{}").findings).toEqual([f]);
  });
});

describe.skipIf(process.platform !== "darwin")("read-only reviewer under the real sandbox", () => {
  test("a shell command cannot write under cwd, and can write to the temp dir", () => {
    // Not under the temp dir, which stays writable.
    const cwd = realpathSync(mkdtempSync(join(process.cwd(), ".fleet-review-ro-")));
    try {
      const profile = sandboxProfile(buildSandboxSpec({ cwd, writeRoots: [], dbPath: join(tmpdir(), "x.sqlite"), platform: "darwin", writePaths: [] }));
      const inside = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `echo x > ${cwd}/a.txt`], { encoding: "utf8" });
      expect(inside.status).not.toBe(0);
      expect(existsSync(join(cwd, "a.txt"))).toBe(false);
      const scratch = join(tmpdir(), `fleet-review-${process.pid}.txt`);
      expect(spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `echo x > ${scratch}`]).status).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("submit_result on a review", () => {
  const run = (input: unknown) => {
    const slot: ResultSlot = { value: null };
    return { slot, out: createSubmitResultTool(slot, { findings: true }).call(input as never, {} as never) };
  };
  test("status=done without findings is refused so the model can fix it", async () => {
    const { slot, out } = run({ status: "done", summary: "s" });
    expect((await out).kind).toBe("error");
    expect(slot.value).toBeNull();
  });
  test("an empty list, or a failure without findings, is accepted", async () => {
    const a = run({ status: "done", summary: "s", findings: [] });
    expect((await a.out).kind).toBe("text");
    expect(a.slot.value?.findings).toEqual([]);
    const b = run({ status: "failed", summary: "s" });
    expect((await b.out).kind).toBe("text");
  });
  test("the schema rejects a finding with no evidence", () => {
    const tool = createSubmitResultTool({ value: null }, { findings: true });
    const { evidence: _e, ...bad } = finding("wrong");
    expect(tool.inputSchema.safeParse({ status: "done", summary: "s", findings: [bad] }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ status: "done", summary: "s", findings: [finding("wrong")] }).success).toBe(true);
  });
  test("a normal worker's tool has no findings field", () => {
    const parsed = createSubmitResultTool({ value: null }).inputSchema.parse({ status: "done", summary: "s", findings: [] });
    expect("findings" in parsed).toBe(false);
  });
});

describe("repair sheet", () => {
  test("worst first, blocking only, and bounded", () => {
    const list = [finding("misleading", "m"), finding("minor", "x"), finding("wrong", "w")];
    expect(blockingFindings(list).map((f) => f.where)).toEqual(["w", "m"]);
    const many = Array.from({ length: 500 }, (_, i) => ({ ...finding("wrong", `f${i}`), problem: "p".repeat(5000) }));
    const sheet = repairSheet("check", many);
    expect(sheet.length).toBeLessThan(35_000);
    expect(sheet).toContain("more; the next review");
    expect(sheet).toContain("Check each one yourself");
  });
});

describe("pipeline validation", () => {
  const envKey = process.env.OPENAI_API_KEY;
  afterEach(() => {
    if (envKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = envKey;
  });
  const load = (stage: Partial<StageDef>) => () => validatePipeline({ name: "t", cwd: "/tmp", jobs: [{ id: "a" }], stages: [{ id: "write", prompt: "w" }, { id: "check", prompt: "r", ...stage }] }, "/tmp");
  test("a review may not read the writer's summary", () => {
    expect(load({ review: {}, prompt: "check {{ prev.summary }}" })).toThrow("prev.summary");
  });
  test("bad combinations are refused", () => {
    expect(load({ review: {}, role: "impl" })).toThrow("role qa");
    expect(load({ review: { repairOn: [] } })).toThrow("repairOn");
    expect(load({ review: { repairOn: ["style" as never] } })).toThrow("repairOn");
  });
  test("an unknown provider, or one with no key, fails at load", () => {
    expect(load({ provider: "nope" })).toThrow("unknown provider");
    delete process.env.OPENAI_API_KEY;
    expect(load({ provider: "openai" })).toThrow("OPENAI_API_KEY");
    process.env.OPENAI_API_KEY = "test";
    expect(load({ provider: "openai" })).not.toThrow();
  });
});
