import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComparison, formatComparison, loadManifest, manifestStats, toMs } from "../src/fleet/compare.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { buildReport, parseSince } from "../src/fleet/report.ts";
import { runFleetCli } from "../src/fleet-cli.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 6, 0, 55);
const sec = (ms: number) => ms / 1000;

/** Shaped like the real OB314 manifest: epoch-second floats, `entries`, `concurrency_limit`, no DONE time. */
function manifest() {
  const inW = sec(T0 + HOUR);
  const before = sec(T0 - 10 * HOUR);
  return {
    concurrency_limit: 5,
    total: 8,
    entries: [
      // In-window first-pass QA.
      { id: "RT-1", status: "DONE", stage: "FINAL", qa_status: "PASS", sent_at: before, qa_sent_at: inW },
      { id: "RT-2", status: "DONE", stage: "FINAL", qa_status: "PASS", sent_at: inW, qa_sent_at: inW },
      // In window, but it needed a repair round: done, not first-pass.
      { id: "RT-3", status: "DONE", stage: "FINAL", qa_status: "PASS", sent_at: inW, qa_sent_at: inW, repair_context: { target_stage: "CLIENT" } },
      // Rejected by QA in the window, still waiting on root: one hold.
      { id: "RT-4", status: "NEEDS_ATTENTION", stage: "FINAL", qa_status: "REJECTED", attention_reason: "qa report invalid", sent_at: inW, qa_sent_at: inW },
      // Done before the window: not counted, not touched.
      { id: "RT-5", status: "DONE", stage: "FINAL", qa_status: "PASS", sent_at: before, qa_sent_at: before },
      // A root reset in the window is a hold that was cleared; the real file holds one object.
      { id: "RT-6", status: "RUNNING", stage: "ENGINE", sent_at: inW, root_reset: { at: inW, prev_reason: "stale" } },
      // Lists are accepted too, each reset counted by its own date.
      { id: "RT-6b", status: "RUNNING", stage: "ENGINE", sent_at: before, root_reset: [{ at: before, prev_reason: "older" }] },
      // Adopted by hand: only an ISO timestamp with a colonless offset.
      { id: "RT-7", status: "DONE", stage: "FINAL", adoption: { adopted_at: "2026-11-05T17:30:00-0800" } },
      // No timestamp at all: visible as undated, never in a window.
      { id: "RT-8", status: "DONE", stage: "FINAL" },
      { id: "RT-9", status: "PENDING", stage: "SPEC" },
    ],
  };
}

const window = { from: T0, to: T0 + 2 * HOUR };

describe("manifest stats (F-3)", () => {
  test("timestamp forms", () => {
    expect(toMs(1793793774.596457)).toBe(1793793774596.457);
    expect(toMs(1793793774596)).toBe(1793793774596);
    expect(toMs("2026-11-03T01:13:05-0800")).toBe(Date.UTC(2026, 10, 3, 9, 13, 5));
    expect(toMs("2026-11-03T09:13:05Z")).toBe(Date.UTC(2026, 10, 3, 9, 13, 5));
    expect(toMs(null)).toBe(null);
    expect(toMs("soon")).toBe(null);
  });

  test("counts the window only, and says how each DONE was dated", () => {
    const s = manifestStats(manifest(), "m.json", window);
    expect(s.seats).toBe(5);
    expect(s.done).toBe(4); // RT-1 2 3 by QA dispatch, RT-7 by adoption
    expect(s.done_time_fields).toEqual({ qa_sent_at: 3, "adoption.adopted_at": 1 });
    expect(s.done_undated).toBe(1);
    expect(s.jobs_touched).toBe(5); // RT-1 2 3 4 6
    expect(s.holds).toBe(2); // RT-4 still waiting, RT-6's in-window reset
    expect(s.qa_first_pass).toEqual({ passed: 2, total: 4 });
    expect(manifestStats(manifest(), "m.json", window, 9).seats).toBe(9);
    expect(manifestStats(manifest().entries, "m.json", window).seats).toBe(null); // a bare array has no limit field
    expect(() => manifestStats({ entries: [] }, "m.json", window)).toThrow(/no manifest entries/);
  });
});

describe("report --compare", () => {
  async function fleet(): Promise<Harness> {
    const h = harness(pipeline({ seats: 3, jobs: [{ id: "a" }, { id: "b" }], stages: [{ id: "spec", prompt: "s" }, { id: "qa", prompt: "q", role: "qa" }] }));
    h.clock = T0;
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 3 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    await h.tick();
    h.clock += HOUR;
    h.finish("a", {});
    h.finish("b", { status: "blocked", summary: "nope" });
    await h.tick();
    h.clock += HOUR;
    h.finish("a", {});
    await h.tick();
    return h;
  }

  test("side-by-side over the fleet's window, per seat on both sides", async () => {
    const h = await fleet();
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    if (!r) throw new Error("no report");
    const c = buildComparison(r, manifestStats(manifest(), "m.json", r.window));
    expect(c.wall_h).toBe(2);
    expect(c.fleet).toMatchObject({ seats: 3, done: 1, done_per_h: 0.5, jobs: 2, holds: 1, holds_per_job: 0.5 });
    expect(c.fleet.done_per_seat_h).toBeCloseTo(1 / 6, 5);
    expect(c.manifest).toMatchObject({ seats: 5, done: 4, done_per_h: 2, holds_per_job: 2 / 5 });
    expect(c.manifest.done_per_seat_h).toBeCloseTo(0.4, 5);
    expect(c.ratio).toBeCloseTo(1 / 6 / 0.4, 5);
    expect(c.first_pass.find((s) => s.stage === "qa")).toEqual({ stage: "qa", fleet: 1, manifest: 0.5 });
    expect(c.first_pass.find((s) => s.stage === "spec")).toEqual({ stage: "spec", fleet: 0.5, manifest: null });
    const text = formatComparison(c);
    expect(text).toContain("done/seat-h");
    expect(text).toMatch(/first-pass qa\s+100%\s+50%/);
    expect(text).toMatch(/first-pass spec\s+50%\s+-/);
    expect(text).toContain("3 by qa_sent_at");
    expect(text).toContain("1 undated");
  });

  test("no seat count on the manifest side: the per-seat cells say so instead of guessing", async () => {
    const h = await fleet();
    const r = buildReport(h.ledger, "t", parseSince("24h"), h.clock);
    if (!r) throw new Error("no report");
    const c = buildComparison(r, manifestStats(manifest().entries, "m.json", r.window));
    expect(c.manifest.done_per_seat_h).toBe(null);
    expect(c.ratio).toBe(null);
    expect(formatComparison(c)).toContain("--compare-seats N");
  });

  describe("CLI", () => {
    const saved = process.env.OPENSEEK_FLEET_DB;
    const realLog = console.log;
    afterEach(() => {
      console.log = realLog;
      if (saved === undefined) delete process.env.OPENSEEK_FLEET_DB;
      else process.env.OPENSEEK_FLEET_DB = saved;
    });

    test("--compare with --compare-seats and --json; the manifest is left as it was", async () => {
      const dir = mkdtempSync(join(tmpdir(), "fleet-cmp-"));
      const db = join(dir, "fleet.sqlite");
      const file = join(dir, "manifest.json");
      writeFileSync(file, JSON.stringify(manifest()));
      const before = readFileSync(file, "utf8");
      const ledger = new FleetLedger(db);
      ledger.seedJobs("t", [{ id: "a" }], Date.now() - HOUR);
      ledger.event("t", null, "daemon-up", {}, Date.now() - HOUR);
      ledger.close();
      process.env.OPENSEEK_FLEET_DB = db;
      const out: string[] = [];
      console.log = (...a: unknown[]) => void out.push(a.join(" "));
      expect(await runFleetCli(["report", "t", "--compare", file, "--compare-seats", "7", "--since", "2h"])).toBe(0);
      expect(out.join("\n")).toContain("compare  fleet t");
      out.length = 0;
      expect(await runFleetCli(["report", "t", "--compare", file, "--compare-seats", "7", "--json"])).toBe(0);
      const parsed = JSON.parse(out[0] ?? "{}") as { report: { name: string }; compare: { manifest: { seats: number } } };
      expect(parsed.report.name).toBe("t");
      expect(parsed.compare.manifest.seats).toBe(7);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(loadManifest(file)).toEqual(manifest());
    });
  });
});
