import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSnapshot, snapshot } from "../src/fleet/api.ts";
import { admit, claimEndpoint, endpointHolders, normalizeEndpoint, parseMetrics, resolveEndpoint, runContextTokens, SeatGovernor, setEndpointWorkers } from "../src/fleet/capacity.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { type PipelineDef, validatePipeline } from "../src/fleet/pipeline.ts";
import { runFleetCli } from "../src/fleet-cli.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

// Trimmed from a real scrape of gpu-box:8001/metrics (2026-11-05).
const metrics = (waiting: number, kv: number, running = 4) => `# HELP vllm:num_requests_running Number of requests in model execution batches.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine="0",model_name="qwen38-exl3-ple8"} ${running}.0
# HELP vllm:num_requests_waiting Number of requests waiting to be processed.
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{engine="0",model_name="qwen38-exl3-ple8"} ${waiting}.0
vllm:num_requests_waiting_by_reason{engine="0",model_name="qwen38-exl3-ple8",reason="capacity"} 99.0
# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.
# TYPE vllm:kv_cache_usage_perc gauge
vllm:kv_cache_usage_perc{engine="0",model_name="qwen38-exl3-ple8"} ${kv}
vllm:prompt_tokens_total{engine="0",model_name="qwen38-exl3-ple8"} 3.360704e+08
`;

const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

const simple = (over: Partial<PipelineDef> = {}) =>
  pipeline({
    seats: 3,
    stages: [{ id: "build", prompt: "build {{job.id}}" }],
    jobs: ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })),
    ...over,
  });

const running = (h: Harness, name = "t") => h.ledger.jobs(name, "running").map((j) => j.job_id);
const ok = (h: Harness, id: string) => h.finish(id, {});
const steps = async (h: Harness, n: number, ms: number) => {
  for (let i = 0; i < n; i++) {
    h.clock += ms;
    await h.tick();
  }
};

describe("metrics parsing", () => {
  test("reads the real vLLM names; by_reason is not the queue; labels and exponents are fine", () => {
    expect(parseMetrics(metrics(3, 0.8644578313253012))).toEqual({ waiting: 3, running: 4, kv: 0.8644578313253012 });
  });
  test("sums queues over engines and takes the fullest KV", () => {
    const t = 'vllm:num_requests_waiting{engine="0"} 1\nvllm:num_requests_waiting{engine="1"} 2\nvllm:kv_cache_usage_perc{engine="0"} 0.2\nvllm:kv_cache_usage_perc{engine="1"} 0.9\n';
    expect(parseMetrics(t)).toEqual({ waiting: 3, running: 0, kv: 0.9 });
  });
  test("osp's reply and other non-metrics are no data, not zero load", () => {
    expect(parseMetrics('{"error":"not_proxied"}')).toBeNull();
    expect(parseMetrics("<html>")).toBeNull();
  });
});

describe("adaptive seats", () => {
  const cfg = { sustainS: 60 };
  const busy = { waiting: 3, running: 4, kv: 0.5 };
  const full = { waiting: 0, running: 4, kv: 0.86 };
  const calm = { waiting: 0, running: 2, kv: 0.3 };

  test("sustained high steps down one per interval, floor 1; sustained low steps back up, ceiling configured", () => {
    const g = new SeatGovernor();
    expect(g.observe(busy, cfg, 3, 0)).toBeNull();
    expect(g.observe(busy, cfg, 3, 59_000)).toBeNull();
    expect(g.observe(busy, cfg, 3, 60_000)).toMatchObject({ from: 3, to: 2 });
    expect(g.seats(3)).toBe(2);
    expect(g.observe(full, cfg, 3, 90_000)).toBeNull(); // KV alone also counts as high; interval restarted
    expect(g.observe(full, cfg, 3, 120_000)).toMatchObject({ from: 2, to: 1 });
    expect(g.observe(busy, cfg, 3, 999_000)).toBeNull(); // floor
    expect(g.seats(3)).toBe(1);
    expect(g.observe(calm, cfg, 3, 1_000_000)).toBeNull();
    expect(g.observe(calm, cfg, 3, 1_060_000)).toMatchObject({ from: 1, to: 2 });
    expect(g.observe(calm, cfg, 3, 1_120_000)).toMatchObject({ from: 2, to: 3 });
    expect(g.observe(calm, cfg, 3, 9_000_000)).toBeNull(); // ceiling
    expect(g.seats(3)).toBe(3);
  });

  test("a dip breaks the streak: not sustained", () => {
    const g = new SeatGovernor();
    g.observe(busy, cfg, 3, 0);
    g.observe(calm, cfg, 3, 50_000);
    expect(g.observe(busy, cfg, 3, 70_000)).toBeNull();
    expect(g.seats(3)).toBe(3);
  });

  test("thresholds are configurable", () => {
    const g = new SeatGovernor();
    const loose = { sustainS: 1, kvHigh: 0.9, waitingHigh: 5 };
    g.observe(busy, loose, 3, 0);
    expect(g.observe({ waiting: 4, running: 1, kv: 0.89 }, loose, 3, 5000)).toBeNull();
    expect(g.seats(3)).toBe(3);
    g.observe({ waiting: 5, running: 1, kv: 0 }, loose, 3, 6000);
    expect(g.observe({ waiting: 5, running: 1, kv: 0 }, loose, 3, 7000)).toMatchObject({ to: 2 });
  });

  test("the scheduler follows it: event out, fewer dispatches, polled at a capped rate", async () => {
    let text = metrics(3, 0.9);
    let polls = 0;
    const h = harness(simple({ capacity: { metricsUrl: "http://m/metrics", sustainS: 60 } }), undefined, undefined, {
      fetchMetrics: async () => {
        polls += 1;
        return text;
      },
    });
    await h.tick();
    expect(running(h)).toHaveLength(3);
    await h.tick();
    await h.tick();
    expect(polls).toBe(1); // many ticks, one clock reading: capped
    await steps(h, 4, 15_000);
    expect(polls).toBe(5);
    expect(h.sched.capacityStatus().seats).toBe(2);
    const ev = h.ledger.events("t", undefined, 100).find((e) => e.kind === "seats-adjust");
    expect(JSON.parse(ev?.data_json ?? "{}")).toMatchObject({ from: 3, to: 2, configured: 3 });
    // Running work is not preempted, but a finished run frees no seat while over the new limit.
    ok(h, "a");
    await h.tick();
    expect(running(h)).toHaveLength(2);
    ok(h, "b");
    await h.tick();
    expect(running(h)).toHaveLength(2); // one replaced
    // Load gone: seats come back.
    text = metrics(0, 0.2);
    await steps(h, 5, 15_000);
    expect(h.sched.capacityStatus().seats).toBe(3);
    expect(running(h)).toHaveLength(3);
  });

  test("metrics failure leaves seats unchanged, breaks the streak, and is reported once", async () => {
    let fail = false;
    const h = harness(simple({ capacity: { metricsUrl: "http://m/metrics", sustainS: 60 } }), undefined, undefined, {
      fetchMetrics: async () => {
        if (fail) throw new Error("connection refused");
        return metrics(3, 0.9);
      },
    });
    await h.tick();
    await steps(h, 4, 15_000);
    expect(h.sched.capacityStatus().seats).toBe(2);
    fail = true;
    await steps(h, 8, 15_000);
    expect(h.sched.capacityStatus().seats).toBe(2); // neither down nor back up
    expect(h.sched.capacityStatus().metrics_failing).toBe(true);
    const kinds = h.ledger.events("t", undefined, 200).map((e) => e.kind);
    expect(kinds.filter((k) => k === "capacity-metrics-failed")).toHaveLength(1);
    // Back, still high: the streak restarts, no step on the first sample.
    fail = false;
    h.clock += 15_000;
    await h.tick();
    expect(h.sched.capacityStatus().seats).toBe(2);
    expect(h.ledger.events("t", undefined, 200).map((e) => e.kind)).toContain("capacity-metrics-ok");
  });

  test("osp's non-metrics body counts as a failure: seats unchanged", async () => {
    const h = harness(simple({ capacity: { metricsUrl: "http://osp/metrics", sustainS: 60 } }), undefined, undefined, { fetchMetrics: async () => '{"error":"not_proxied"}' });
    await h.tick();
    await steps(h, 8, 15_000);
    expect(h.sched.capacityStatus().seats).toBe(3);
    expect(h.sched.capacityStatus().metrics_failing).toBe(true);
  });

  test("no capacity config, no polling", async () => {
    let polls = 0;
    const h = harness(simple(), undefined, undefined, { fetchMetrics: async () => { polls += 1; return ""; } });
    await steps(h, 3, 60_000);
    expect(polls).toBe(0);
    expect(h.sched.capacityStatus().seats).toBe(3);
  });
});

describe("context admission", () => {
  const base = { budget: 100_000, inflightTokens: 60_000, inflightRuns: 2, freshTokens: 10_000 };

  test("verdicts", () => {
    expect(admit({ ...base, carryTokens: 30_000 })).toBe("carry");
    expect(admit({ ...base, carryTokens: 50_000 })).toBe("fresh"); // oversized carry prefers a hand-off
    expect(admit({ ...base, carryTokens: null })).toBe("fresh");
    expect(admit({ ...base, inflightTokens: 95_000, carryTokens: 50_000 })).toBe("defer");
    expect(admit({ ...base, inflightTokens: 95_000, carryTokens: null })).toBe("defer");
  });

  test("an idle fleet always runs one, even over budget, the cheaper way", () => {
    expect(admit({ ...base, inflightTokens: 0, inflightRuns: 0, carryTokens: 500_000, freshTokens: 200_000 })).toBe("fresh");
    expect(admit({ ...base, inflightTokens: 0, inflightRuns: 0, carryTokens: null, freshTokens: 200_000 })).toBe("fresh");
    expect(admit({ ...base, inflightTokens: 0, inflightRuns: 0, carryTokens: 50_000 })).toBe("carry");
  });

  test("run context: provider usage first, then the thread, then a new worker's estimate", () => {
    expect(runContextTokens({ last_prompt_tokens: 42_000, messages_json: "x".repeat(900_000), prompt: "p" })).toBe(42_000);
    expect(runContextTokens({ last_prompt_tokens: null, messages_json: "x".repeat(90_000), prompt: "p" })).toBe(30_000);
    expect(runContextTokens({ last_prompt_tokens: null, messages_json: null, prompt: "p".repeat(300) })).toBe(8_100);
  });

  test("dispatch defers past the budget, with one event per wait, and resumes when context frees up", async () => {
    const h = harness(simple({ kvBudgetTokens: 100_000 }));
    await h.tick();
    // Fresh runs est. ≈8K each: all 3 seats fill.
    expect(running(h)).toHaveLength(3);
    h.agents.updateRun(h.run("a"), { last_prompt_tokens: 95_000 });
    ok(h, "b");
    await h.tick();
    await h.tick();
    // a 95K + c ≈8K is already over; d must wait though a seat is free.
    expect(running(h).sort()).toEqual(["a", "c"]);
    const defers = h.ledger.events("t", undefined, 100).filter((e) => e.kind === "admission-defer");
    expect(defers.map((e) => e.job_id).sort()).toEqual(["d", "e", "f"]); // one each, across two ticks
    h.agents.updateRun(h.run("a"), { last_prompt_tokens: 10_000 });
    await h.tick();
    expect(running(h)).toHaveLength(3);
  });

  test("always allows one run: a single over-budget job still dispatches", async () => {
    const h = harness(simple({ kvBudgetTokens: 1000, jobs: [{ id: "a" }, { id: "b" }] }));
    await h.tick();
    expect(running(h)).toEqual(["a"]);
    ok(h, "a");
    await h.tick();
    expect(running(h)).toEqual(["b"]);
  });

  test("an oversized carry starts fresh with the hand-off note when that fits", async () => {
    const stages = [
      { id: "one", prompt: "one {{job.id}}" },
      { id: "two", prompt: "two {{job.id}}" },
    ];
    const h = harness(simple({ stages, kvBudgetTokens: 60_000, jobs: [{ id: "a" }, { id: "z" }], seats: 2 }));
    await h.tick();
    expect(running(h)).toEqual(["a", "z"]);
    h.agents.updateRun(h.run("z"), { last_prompt_tokens: 25_000 });
    // a's thread: 45K by usage, so carry = 25K + 45K > 60K, fresh ≈ 25K + 8K fits.
    const implA = h.run("a");
    h.agents.updateRun(implA, { last_prompt_tokens: 45_000 });
    ok(h, "a");
    await h.tick();
    expect(h.continued).toEqual([]);
    const launched = h.launched.at(-1);
    expect(launched?.name).toBe("t:a:two");
    expect(launched?.prompt).toContain("Earlier stages of job a were done in a previous session");
    const ev = h.ledger.events("t", "a", 20).find((e) => e.kind === "carry-budget");
    expect(JSON.parse(ev?.data_json ?? "{}").reason).toBe("kvBudgetTokens");
  });

  test("the integrator waits for the budget too, and is never starved once work drains", async () => {
    const stages = [
      { id: "impl", prompt: "impl", writes: "reports" as const },
      { id: "int", prompt: "integrate", batch: { min: 1, max: 1 } },
    ];
    const h = harness(simple({ stages, kvBudgetTokens: 20_000, jobs: [{ id: "a" }, { id: "b" }], seats: 2 }));
    await h.tick();
    h.agents.updateRun(h.run("b"), { last_prompt_tokens: 19_000 });
    ok(h, "a");
    await h.tick();
    const b = h.ledger.activeBatch("t");
    expect(b?.status).toBe("draining"); // reports stage b holds the budget
    h.agents.updateRun(h.run("b"), { status: "completed", result_json: JSON.stringify({ status: "done", summary: "x" }) });
    await h.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("building");
  });
});

describe("endpoint registry", () => {
  const URL_A = "http://192.0.2.15:8001";

  test("keys ignore path and case; explicit endpoint wins", () => {
    expect(normalizeEndpoint("HTTP://192.0.2.15:8001/v1/")).toBe(URL_A);
    expect(normalizeEndpoint("http://192.0.2.15:8001/c/openseek/v1")).toBe(URL_A);
    const d = validatePipeline({ name: "x", cwd: "/r", jobs: [], stages: [{ id: "s", prompt: "p" }] }, "/");
    expect(resolveEndpoint({ ...d, endpoint: "http://a:1/v1" }, "http://b:2")).toBe("http://a:1");
    expect(resolveEndpoint(d, "http://b:2/v1")).toBe("http://b:2");
    expect(resolveEndpoint({ ...d, capacity: { metricsUrl: "http://c:3/metrics" } })).toBe("http://c:3");
    expect(resolveEndpoint(d)).toBe("(default)");
  });

  test("claim is all-or-nothing against other holders; expired rows stop counting", () => {
    const L = new FleetLedger(":memory:");
    setEndpointWorkers(L.db, URL_A, "ext:ob", 5, 60_000, 0);
    expect(claimEndpoint(L.db, URL_A, "fleet:t", 1, 6, 60_000, 10)).toBe(true);
    expect(claimEndpoint(L.db, URL_A, "fleet:t", 2, 6, 60_000, 10)).toBe(false);
    expect(endpointHolders(L.db, URL_A, 10).find((h) => h.owner === "fleet:t")?.workers).toBe(1);
    expect(claimEndpoint(L.db, URL_A, "fleet:t", 6, 6, 60_000, 60_001)).toBe(true); // reservation lapsed
    setEndpointWorkers(L.db, URL_A, "ext:ob", 0, 60_000, 60_002);
    expect(endpointHolders(L.db, URL_A, 60_002).map((h) => h.owner)).toEqual(["fleet:t"]);
  });

  test("two fleets on one endpoint never exceed the cap together", async () => {
    const ledger = new FleetLedger(":memory:");
    const t = harness(simple({ maxEndpointWorkers: 4, endpoint: URL_A }), ledger);
    const u = harness(simple({ name: "u", maxEndpointWorkers: 4, endpoint: URL_A }), ledger);
    u.clock = t.clock;
    const total = () => running(t, "t").length + running(u, "u").length;
    await t.tick();
    await u.tick();
    expect(running(t, "t")).toHaveLength(3);
    expect(running(u, "u")).toHaveLength(1);
    expect(total()).toBe(4);
    const capped = ledger.events("u", undefined, 50).filter((e) => e.kind === "endpoint-capped");
    expect(capped).toHaveLength(1);
    await u.tick();
    await u.tick();
    expect(ledger.events("u", undefined, 50).filter((e) => e.kind === "endpoint-capped")).toHaveLength(1); // once per spell
    // A freed slot goes to whoever asks first; the sum still holds.
    ok(t, "a");
    await t.tick();
    await u.tick();
    expect(total()).toBe(4);
    // t's heartbeat lapses (daemon gone): its slots return.
    u.clock += 61_000;
    await u.tick();
    expect(running(u, "u")).toHaveLength(3);
  });

  test("the integrator claims a slot as well", async () => {
    const ledger = new FleetLedger(":memory:");
    const stages = [
      { id: "impl", prompt: "impl" },
      { id: "int", prompt: "integrate", batch: { min: 1, max: 1 } },
    ];
    const h = harness(simple({ stages, maxEndpointWorkers: 1, endpoint: URL_A, jobs: [{ id: "a" }] }), ledger);
    setEndpointWorkers(ledger.db, URL_A, "ext:ob", 1, 3_600_000, h.clock);
    await h.tick();
    expect(running(h)).toEqual([]); // no slot for the job
    setEndpointWorkers(ledger.db, URL_A, "ext:ob", 0, 0, h.clock);
    await h.tick();
    ok(h, "a");
    setEndpointWorkers(ledger.db, URL_A, "ext:ob", 1, 3_600_000, h.clock);
    await h.tick();
    const b = h.ledger.activeBatch("t");
    expect(b?.status).toBe("draining");
    setEndpointWorkers(ledger.db, URL_A, "ext:ob", 0, 0, h.clock);
    await h.tick();
    expect(h.ledger.batch(b?.id ?? 0)?.status).toBe("building");
  });

  test("a fleet without a cap still publishes its count for those that have one", async () => {
    const ledger = new FleetLedger(":memory:");
    const free = harness(simple({ endpoint: URL_A }), ledger);
    await free.tick();
    expect(endpointHolders(ledger.db, URL_A, free.clock)).toEqual([expect.objectContaining({ owner: "fleet:t", workers: 3 })]);
    const capped = harness(simple({ name: "u", maxEndpointWorkers: 4, endpoint: URL_A }), ledger);
    capped.clock = free.clock;
    await capped.tick();
    expect(running(capped, "u")).toHaveLength(1);
  });

  test("`fleet reserve` holds slots until its TTL, can list and clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-reserve-"));
    tmp.push(dir);
    const db = join(dir, "fleet.sqlite");
    const prev = process.env.OPENSEEK_FLEET_DB;
    process.env.OPENSEEK_FLEET_DB = db;
    const logs: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      expect(await runFleetCli(["reserve", "--endpoint", `${URL_A}/v1`, "--workers", "5", "--ttl", "10m", "--owner", "ob314"])).toBe(0);
      expect(logs.join("\n")).toContain(`${URL_A}: 5 worker(s)`);
      expect(logs.join("\n")).toContain("ext:ob314");
      const L = new FleetLedger(db);
      const before = Date.now();
      const holder = endpointHolders(L.db, URL_A, before)[0];
      expect(holder?.workers).toBe(5);
      expect(Math.abs((holder?.expires_at ?? 0) - before - 10 * 60_000)).toBeLessThan(5000);
      // A real scheduler sees it.
      const h = harness(simple({ maxEndpointWorkers: 6, endpoint: URL_A }), L, undefined, { now: () => before });
      await h.tick();
      expect(running(h)).toHaveLength(1);
      expect(endpointHolders(L.db, URL_A, before + 10 * 60_000 + 1).map((x) => x.owner)).toEqual([]);
      L.close();
      logs.length = 0;
      expect(await runFleetCli(["reserve", "--endpoint", URL_A])).toBe(0);
      expect(logs.join("\n")).toContain("ext:ob314");
      expect(await runFleetCli(["reserve", "--endpoint", URL_A, "--workers", "0", "--owner", "ob314"])).toBe(0);
      const L2 = new FleetLedger(db);
      expect(endpointHolders(L2.db, URL_A, Date.now()).map((x) => x.owner)).not.toContain("ext:ob314");
      L2.close();
      expect(await runFleetCli(["reserve", "--workers", "1"])).toBe(2);
      expect(await runFleetCli(["reserve", "--endpoint", URL_A, "--workers", "x"])).toBe(2);
    } finally {
      console.log = log;
      if (prev === undefined) delete process.env.OPENSEEK_FLEET_DB;
      else process.env.OPENSEEK_FLEET_DB = prev;
    }
  });

  test("fleet status shows effective seats, metrics and holders", async () => {
    const ledger = new FleetLedger(":memory:");
    const h = harness(simple({ capacity: { metricsUrl: "http://m/metrics", sustainS: 60 }, maxEndpointWorkers: 6, endpoint: URL_A }), ledger, undefined, { fetchMetrics: async () => metrics(3, 0.86) });
    setEndpointWorkers(ledger.db, URL_A, "ext:ob314", 2, 3_600_000, h.clock);
    await h.tick();
    await steps(h, 4, 15_000);
    ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: 0, heartbeat_at: 0, paused: 0, pause_reason: null, pipeline_path: "/p", pipeline_rev: "r", seats: 3 });
    ledger.updateDaemon("t", { capacity_json: JSON.stringify(h.sched.capacityStatus()) });
    const snap = snapshot(ledger, "t");
    expect(snap?.capacity?.seats).toBe(2);
    const text = formatSnapshot(snap as never, () => "1m");
    expect(text).toContain("/2 (configured 3)");
    expect(text).toContain("kv 86% · waiting 3 · running 4");
    expect(text).toContain(`endpoint ${URL_A}: 5/6 workers (ext:ob314=2 fleet:t=3)`);
  });

  test("validation", () => {
    const base = { name: "x", cwd: "/r", jobs: [], stages: [{ id: "s", prompt: "p" }] };
    expect(() => validatePipeline({ ...base, capacity: { kvHigh: 1.5 } }, "/")).toThrow(/kvHigh/);
    expect(() => validatePipeline({ ...base, capacity: { metricsUrl: "nope" } }, "/")).toThrow(/metricsUrl/);
    expect(() => validatePipeline({ ...base, capacity: { sustainS: 0 } }, "/")).toThrow(/sustainS/);
    expect(() => validatePipeline({ ...base, kvBudgetTokens: 0 }, "/")).toThrow(/kvBudgetTokens/);
    expect(() => validatePipeline({ ...base, maxEndpointWorkers: 1.5 }, "/")).toThrow(/maxEndpointWorkers/);
  });
});
