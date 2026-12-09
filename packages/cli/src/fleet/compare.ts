// `fleet report --compare <manifest.json>` (OPEN-ISSUES F-3): the same window
// counted from an OB314 manifest, next to the fleet's numbers. The manifest is
// only read. It has no transition log, just the latest timestamp of each kind per
// entry, so its numbers are approximate and the table says how.

import { readFileSync } from "node:fs";
import type { Report } from "./report.ts";

type Entry = Record<string, unknown>;

/** First field present wins. QA dispatch stands in for DONE when nothing better exists: the real time is minutes later. */
const DONE_TIME_FIELDS = ["done_at", "completed_at", "finished_at", "qa_sent_at", "updated_utc", "adoption.adopted_at", "sent_at"];
const TOUCH_FIELDS = ["done_at", "completed_at", "finished_at", "sent_at", "qa_sent_at", "spec_ahead_at", "spec_parked_at", "spec_unparked_at", "updated_utc"];

export interface ManifestStats {
  file: string;
  seats: number | null;
  done: number;
  /** Which field dated each counted DONE. */
  done_time_fields: Record<string, number>;
  /** DONE entries with no timestamp at all: not counted in any window. */
  done_undated: number;
  jobs_touched: number;
  holds: number;
  /** QA verdicts on entries sent to QA in the window; null when none. */
  qa_first_pass: { passed: number; total: number } | null;
}

/** Epoch seconds / ms, or an ISO string. */
export function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v >= 1e12 ? v : v * 1000;
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function field(e: Entry, path: string): unknown {
  let cur: unknown = e;
  for (const k of path.split(".")) cur = cur && typeof cur === "object" ? (cur as Entry)[k] : undefined;
  return cur;
}

/** The manifest stores some of these as one object, some as a list. */
function records(v: unknown): Entry[] {
  if (Array.isArray(v)) return v as Entry[];
  return v && typeof v === "object" ? [v as Entry] : [];
}

function resets(e: Entry): number[] {
  return records(e.root_reset)
    .map((x) => toMs(x?.at))
    .filter((t): t is number => t !== null);
}

export function loadManifest(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function manifestStats(data: unknown, file: string, window: { from: number; to: number }, seats?: number): ManifestStats {
  const entries: Entry[] = Array.isArray(data) ? data : Array.isArray((data as Entry)?.entries) ? ((data as Entry).entries as Entry[]) : [];
  if (entries.length === 0) throw new Error(`${file}: no manifest entries found (expected an array or .entries)`);
  const inWin = (t: number | null) => t !== null && t >= window.from && t <= window.to;
  const limit = (data as Entry)?.concurrency_limit;
  const out: ManifestStats = {
    file,
    seats: seats ?? (typeof limit === "number" ? limit : null),
    done: 0,
    done_time_fields: {},
    done_undated: 0,
    jobs_touched: 0,
    holds: 0,
    qa_first_pass: null,
  };
  let qaTotal = 0;
  let qaPassed = 0;
  for (const e of entries) {
    const rs = resets(e);
    const touched = TOUCH_FIELDS.some((f) => inWin(toMs(field(e, f)))) || rs.some(inWin);
    if (touched) out.jobs_touched += 1;
    if (e.status === "DONE") {
      const f = DONE_TIME_FIELDS.find((k) => toMs(field(e, k)) !== null);
      if (!f) out.done_undated += 1;
      else if (inWin(toMs(field(e, f)))) {
        out.done += 1;
        out.done_time_fields[f] = (out.done_time_fields[f] ?? 0) + 1;
      }
    }
    // Holds: root resets dated in the window, plus whatever still needs attention (its start is not recorded).
    out.holds += rs.filter(inWin).length + (touched && e.status === "NEEDS_ATTENTION" ? 1 : 0);
    if (inWin(toMs(e.qa_sent_at)) && e.qa_status) {
      qaTotal += 1;
      const repaired = records(e.repair_context).length > 0 || records(e.root_reset).length > 0;
      if (e.qa_status === "PASS" && !repaired) qaPassed += 1;
    }
  }
  if (qaTotal > 0) out.qa_first_pass = { passed: qaPassed, total: qaTotal };
  return out;
}

export interface Comparison {
  window: { from: number; to: number };
  wall_h: number;
  fleet: { name: string; seats: number; done: number; done_per_h: number; done_per_seat_h: number; holds: number; jobs: number; holds_per_job: number | null };
  manifest: ManifestStats & { done_per_h: number; done_per_seat_h: number | null; holds_per_job: number | null };
  /** fleet ÷ manifest on done/seat-h: the M4 throughput number (target ≥1.5). */
  ratio: number | null;
  first_pass: Array<{ stage: string; fleet: number | null; manifest: number | null }>;
}

/** Both sides divide by seats × the same wall window, so a daemon's downtime counts against it like anyone's. */
export function buildComparison(r: Report, stats: ManifestStats): Comparison {
  const wall_h = r.wall_ms / 3_600_000;
  const perH = (n: number) => (wall_h > 0 ? n / wall_h : 0);
  const perSeatH = (n: number, seats: number | null) => (seats && wall_h > 0 ? n / (seats * wall_h) : null);
  const fleetSeat = perSeatH(r.jobs_done, r.seats) ?? 0;
  const manifestSeat = perSeatH(stats.done, stats.seats);
  const holds = Object.values(r.holds).reduce((a, b) => a + b, 0);
  const qaManifest = stats.qa_first_pass ? stats.qa_first_pass.passed / stats.qa_first_pass.total : null;
  const rows = r.stages.map((s) => ({ stage: s.stage, fleet: s.first_pass, manifest: s.role === "qa" ? qaManifest : null }));
  if (qaManifest !== null && !r.stages.some((s) => s.role === "qa")) rows.push({ stage: "qa", fleet: null, manifest: qaManifest });
  return {
    window: r.window,
    wall_h,
    fleet: { name: r.name, seats: r.seats, done: r.jobs_done, done_per_h: perH(r.jobs_done), done_per_seat_h: fleetSeat, holds, jobs: r.jobs_touched, holds_per_job: r.jobs_touched ? holds / r.jobs_touched : null },
    manifest: { ...stats, done_per_h: perH(stats.done), done_per_seat_h: manifestSeat, holds_per_job: stats.jobs_touched ? stats.holds / stats.jobs_touched : null },
    ratio: manifestSeat ? fleetSeat / manifestSeat : null,
    first_pass: rows,
  };
}

export function formatComparison(c: Comparison): string {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const num = (x: number | null, digits = 2) => (x === null ? "-" : x.toFixed(digits));
  const pct = (x: number | null) => (x === null ? "-" : `${Math.round(x * 100)}%`);
  const row = (label: string, a: string, b: string) => `  ${label.padEnd(20)} ${a.padStart(9)} ${b.padStart(9)}`;
  const { fleet: f, manifest: m } = c;
  const dated = Object.entries(m.done_time_fields).map(([k, v]) => `${v} by ${k}`).join(", ") || "none in window";
  return [
    `compare  fleet ${f.name} vs ${m.file}`,
    `window   ${iso(c.window.from)} → ${iso(c.window.to)} UTC (${c.wall_h.toFixed(1)}h)`,
    row("", "fleet", "manifest"),
    row("seats", String(f.seats), m.seats === null ? "-" : String(m.seats)),
    row("done", String(f.done), String(m.done)),
    row("done/h", num(f.done_per_h), num(m.done_per_h)),
    row("done/seat-h", num(f.done_per_seat_h), num(m.done_per_seat_h)),
    row("holds/job", num(f.holds_per_job), num(m.holds_per_job)),
    ...c.first_pass.map((s) => row(`first-pass ${s.stage}`, pct(s.fleet), pct(s.manifest))),
    `fleet ÷ manifest done/seat-h: ${c.ratio === null ? "-" : `${c.ratio.toFixed(2)}×`}${m.seats === null ? " (pass --compare-seats N)" : ""}`,
    `manifest: done dated ${dated}${m.done_undated ? `; ${m.done_undated} undated, not counted` : ""}. It keeps only the latest timestamps, so holds are a lower bound and qa_sent_at dates a job at QA dispatch, before its real DONE.`,
  ].join("\n");
}
