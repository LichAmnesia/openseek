import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { act, snapshot } from "../src/fleet/api.ts";
import { exportView } from "../src/fleet/export.ts";
import { buildReport, formatReport, parseSince } from "../src/fleet/report.ts";
import { fleetFetch, serveMcp } from "../src/fleet/serve.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

/** SPEC(reports) → ENGINE → INTEGRATE(batch) → QA, with a daemon row so status/report have a daemon. */
async function scenario(): Promise<Harness> {
  const p = pipeline({
    seats: 2,
    stages: [
      { id: "SPEC", prompt: "s", writes: "reports" },
      { id: "ENGINE", prompt: "e" },
      { id: "INTEGRATE", prompt: "i {{batch.jobs}}", batch: { min: 2 } },
      { id: "QA", prompt: "q", role: "qa" },
    ],
    jobs: [{ id: "a" }, { id: "b" }, { id: "c" }],
  });
  const h = harness(p);
  h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 2 });
  h.ledger.event("t", null, "daemon-up", {}, h.clock);
  await h.tick(); // a b SPEC
  h.clock += 10 * 60_000;
  h.finish("a", {});
  h.finish("b", {});
  await h.tick(); // a b ENGINE
  h.clock += 20 * 60_000;
  h.finish("a", {});
  h.finish("b", { status: "blocked", summary: "source truncated", details: "line 1 cut at 2000" });
  await h.tick(); // a ready (b held, c upstream) ; c SPEC
  h.clock += 5 * 60_000;
  h.finish("c", {});
  await h.tick(); // c ENGINE
  return h;
}

describe("fleet api", () => {
  test("snapshot: counts incl. held, holds carry rev and the worker's words", async () => {
    const h = await scenario();
    const s = snapshot(h.ledger, "t", h.clock);
    expect(s?.counts.held).toBe(1);
    expect(s?.holds[0]?.job).toBe("b");
    expect(s?.holds[0]?.reason).toContain("cut at 2000");
    expect(typeof s?.holds[0]?.rev).toBe("number");
  });

  test("act: stale expected_rev → 409; current rev → applied on the next tick", async () => {
    const h = await scenario();
    const rev = h.ledger.job("t", "b")?.rev ?? -1;
    const stale = await act(h.ledger, "t", { job: "b", op: "resume", expected_rev: rev - 1 });
    expect(stale).toMatchObject({ ok: false, status: 409 });
    const ok = await act(h.ledger, "t", { job: "b", op: "resume", note: "use sources-full/b.json", expected_rev: rev });
    expect(ok.ok).toBe(true);
    await h.tick();
    expect(h.ledger.job("t", "b")?.status).not.toBe("held");
    expect(await act(h.ledger, "t", { job: "zz", op: "resume" })).toMatchObject({ ok: false, status: 404 });
    expect(await act(h.ledger, "t", { job: "b", op: "explode" })).toMatchObject({ ok: false, status: 400 });
  });

  test("HTTP: status, job detail, actions with 409", async () => {
    const h = await scenario();
    const f = fleetFetch(h.ledger, undefined);
    const st = (await (await f(new Request("http://x/v1/fleet/t/status"))).json()) as { counts: { held: number } };
    expect(st.counts.held).toBe(1);
    const detail = (await (await f(new Request("http://x/v1/fleet/t/jobs/b"))).json()) as { job: { rev: number }; stage_runs: unknown[] };
    expect(detail.stage_runs.length).toBe(2);
    const r409 = await f(new Request("http://x/v1/fleet/t/jobs/b/actions", { method: "POST", body: JSON.stringify({ op: "resume", expected_rev: detail.job.rev + 5 }) }));
    expect(r409.status).toBe(409);
    const r202 = await f(new Request("http://x/v1/fleet/t/jobs/b/actions", { method: "POST", body: JSON.stringify({ op: "retry", expected_rev: detail.job.rev }) }));
    expect(r202.status).toBe(202);
    const authed = fleetFetch(h.ledger, "sekret");
    expect((await authed(new Request("http://x/v1/fleet/t/status"))).status).toBe(401);
    expect((await authed(new Request("http://x/v1/fleet/t/status", { headers: { authorization: "Bearer sekret" } }))).status).toBe(200);
  });

  test("MCP: initialize, tools/list, a hold handled entirely through tools", async () => {
    const h = await scenario();
    const input = new PassThrough();
    const out: Array<{ id: number; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> }; error?: unknown }> = [];
    const done = serveMcp(h.ledger, input, (s) => out.push(JSON.parse(s)));
    const rev = h.ledger.job("t", "b")?.rev;
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fleet_holds", arguments: { name: "t" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fleet_status", arguments: { name: "t" } } },
    ];
    for (const l of lines) input.write(`${JSON.stringify(l)}\n`);
    // fleet_act waits for the daemon: tick it while the call is pending.
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fleet_act", arguments: { name: "t", job: "b", op: "resume", note: "go", expected_rev: rev } } })}\n`);
    for (let i = 0; i < 20 && !out.some((o) => o.id === 5); i++) {
      await Bun.sleep(100);
      await h.sched.tick();
    }
    input.end();
    await done;
    expect(out.find((o) => o.id === 2)?.result?.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(["fleet_status", "fleet_holds", "fleet_act", "fleet_report"]));
    expect(out.find((o) => o.id === 3)?.result?.content?.[0]?.text).toContain("source truncated");
    expect(out.find((o) => o.id === 4)?.result?.content?.[0]?.text).toContain("fleet t");
    expect(out.find((o) => o.id === 5)?.result?.content?.[0]?.text).toContain("resumed");
    expect(out.some((o) => (o as { id?: unknown }).id === undefined)).toBe(false); // notifications get no reply
  });

  test("report: time split, utilization, holds, per-stage first-pass", async () => {
    const h = await scenario();
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(r?.wall_ms).toBe(35 * 60_000);
    expect(r?.seats).toBe(2);
    expect(r?.holds).toEqual({ blocked: 1 });
    expect(r?.stages.find((s) => s.stage === "SPEC")?.first_pass).toBe(1);
    expect(r?.utilization).toBeGreaterThan(0.5);
    expect(formatReport(r as NonNullable<typeof r>)).toContain("implementation");
  });

  test("F-6: wasted seat time is split out and left out of utilization; done/h and done/seat-h are reported", async () => {
    const h = harness(
      pipeline({
        seats: 2,
        jobs: [{ id: "a" }, { id: "b" }],
        stages: [
          { id: "impl", prompt: "i", gate: "g" },
          { id: "qa", prompt: "q", role: "qa", preflight: "probe", repair: "impl", repairRounds: 3 },
        ],
      }),
    );
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 2 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    const min = 60_000;
    await h.tick(); // a, b impl
    // a: 10 min passes → QA. b: 10 min then a failed run, replaced on a fresh worker (10 wasted).
    h.clock += 10 * min;
    h.finish("a", {});
    h.agents.updateRun(h.run("b"), { status: "failed", error: "other: tool crashed" });
    await h.tick(); // a's preflight, b's fresh worker
    await h.tick(); // a's QA
    // a: 30 min of QA, then a verdict the environment explains (its re-QA preflight fails). b: gate fails (30 wasted).
    h.clock += 30 * min;
    h.finish("a", { status: "failed", summary: "page never loaded" });
    h.gateResults.push({ ok: false, code: 1, output: "nope", timedOut: false });
    h.finish("b", {});
    await h.tick(); // a repair dispatched; b back on the same thread
    expect(h.ledger.job("t", "a")?.stage_index).toBe(0);
    // Then both pass impl in 10 min; QA preflight fails for a, passes for b; b's QA passes in 10 min.
    h.clock += 10 * min;
    h.finish("a", {});
    h.finish("b", {});
    h.gateResults.push(
      { ok: true, code: 0, output: "", timedOut: false }, // a gate
      { ok: true, code: 0, output: "", timedOut: false }, // b gate
      { ok: false, code: 2, output: "chrome: cannot load", timedOut: false }, // a preflight
      { ok: true, code: 0, output: "", timedOut: false }, // b preflight
    );
    await h.tick();
    await h.tick();
    expect(h.ledger.job("t", "a")?.hold_kind).toBe("env_failed");
    h.clock += 10 * min;
    h.finish("b", {});
    await h.tick();
    expect(h.ledger.job("t", "b")?.status).toBe("done");

    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    const s = r?.seat_ms;
    expect(r?.wall_ms).toBe(60 * min);
    expect(s?.capacity).toBe(120 * min);
    // Wasted: b's crashed run (10) + b's gate-failed run (30) + a's env-explained QA (30).
    expect(s?.wasted).toBe(70 * min);
    // Useful: a impl 10 + 10, b impl 10 (after the gate fix), b QA 10.
    expect(s?.impl).toBe(30 * min);
    expect(s?.qa).toBe(10 * min);
    expect((s?.impl ?? 0) + (s?.qa ?? 0) + (s?.integrator ?? 0) + (s?.wasted ?? 0) + (s?.idle ?? 0)).toBe(s?.capacity ?? -1);
    expect(r?.utilization).toBeCloseTo(40 / 120, 5);
    expect(r?.jobs_done).toBe(1);
    expect(r?.per_hour).toBeCloseTo(1, 5);
    expect(r?.per_seat_hour).toBeCloseTo(0.5, 5);
    const text = formatReport(r as NonNullable<typeof r>);
    expect(text).toContain("wasted");
    expect(text).toContain("0.50/seat-h");
  });

  test("F-6: a QA run that found a real defect is not wasted; blocked counts only once a new worker replaces it", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "i", prompt: "i" }, { id: "qa", prompt: "q", role: "qa", repair: "i", repairRounds: 2 }] }));
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 1 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    await h.tick();
    h.finish("a", {});
    await h.tick();
    h.clock += 600_000;
    h.finish("a", { status: "failed", summary: "real bug" });
    await h.tick();
    let r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(r?.seat_ms.wasted).toBe(0);
    expect(r?.seat_ms.qa).toBe(600_000);
    h.clock += 600_000;
    h.finish("a", { status: "blocked", summary: "need a key" });
    await h.tick();
    r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(r?.seat_ms.wasted).toBe(0); // still held: nothing replaced it yet
    h.ledger.addAction("t", "retry", "a", null);
    await h.tick();
    r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(r?.seat_ms.wasted).toBe(600_000);
  });

  test("F-6: integrator attempts that fail and probes that fail count as wasted", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }], stages: [{ id: "I", prompt: "i", batch: { min: 1 }, gate: "g" }, { id: "qa", prompt: "q", role: "qa", preflight: "probe" }] }));
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 1 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    await h.tick();
    const b = () => h.ledger.activeBatch("t");
    h.clock += 600_000;
    h.gateResults.push({ ok: false, code: 1, output: "nope", timedOut: false });
    h.agents.updateRun(b()?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "s" }) });
    await h.tick(); // gate fails, integrator retried
    h.clock += 300_000;
    h.agents.updateRun(b()?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "s" }) });
    await h.tick(); // built
    // A probe that held a seat for 2 min and failed.
    h.ledger.event("t", "a", "preflight-fail", { stage: "qa", ms: 120_000, code: 1, timedOut: false, consecutive: 1 }, h.clock);
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    expect(r?.seat_ms.integrator).toBe(300_000);
    expect(r?.seat_ms.wasted).toBe(600_000 + 120_000);
  });

  test("a pause from preflight failures counts as paused time", async () => {
    const h = harness(pipeline({ seats: 1, jobs: [{ id: "a" }] }));
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 1 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    h.ledger.event("t", null, "env-pause", { stage: "qa" }, h.clock + 1000);
    expect(buildReport(h.ledger, "t", parseSince("24h"), h.clock + 61_000)?.paused_ms).toBe(60_000);
  });

  test("export ob314-manifest maps fleet states to manifest statuses", async () => {
    const h = await scenario();
    const view = exportView(h.ledger, "t", "ob314-manifest", new Set([2])) as { entries: Array<{ id: string; status: string }> };
    expect(Object.fromEntries(view.entries.map((e) => [e.id, e.status]))).toEqual({ a: "READY_INTEGRATION", b: "NEEDS_ATTENTION", c: "IN_PROGRESS" });
  });
});
