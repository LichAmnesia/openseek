// `fleet report` (FLEET.md §9): where the time went — the OB314 §1 table
// (no controller / holds / freeze / implementation / QA) rebuilt from the
// ledger's stage_runs, batches and events.

import type { AgentStore } from "../agent/store.ts";
import type { BatchRow, FleetLedger } from "./ledger.ts";
import { addSplits, NO_TIME, runTimeSplit, type TimeSplit } from "./time-split.ts";

type Iv = [number, number];

const clip = (iv: Iv, w: Iv): number => Math.max(0, Math.min(iv[1], w[1]) - Math.max(iv[0], w[0]));
const sum = (ivs: Iv[], w: Iv): number => ivs.reduce((a, iv) => a + clip(iv, w), 0);

/** Union length (for overlapping intervals like "paused"). */
function unionLen(ivs: Iv[], w: Iv): number {
  const xs = ivs
    .map(([a, b]): Iv => [Math.max(a, w[0]), Math.min(b, w[1])])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur: Iv | null = null;
  for (const iv of xs) {
    if (!cur || iv[0] > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [iv[0], iv[1]];
    } else cur[1] = Math.max(cur[1], iv[1]);
  }
  return total + (cur ? cur[1] - cur[0] : 0);
}

export interface Report {
  name: string;
  window: { from: number; to: number };
  wall_ms: number;
  daemon_down_ms: number;
  paused_ms: number;
  freeze_ms: number;
  seats: number;
  /** capacity = impl + qa + integrator + wasted + idle; wasted = seat time with nothing to show for it. */
  seat_ms: { capacity: number; impl: number; qa: number; integrator: number; wasted: number; idle: number };
  /** Useful share of capacity: (impl + qa + integrator) / capacity, wasted excluded. */
  utilization: number;
  jobs_done: number;
  per_hour: number;
  per_seat_hour: number;
  /** Jobs dispatched in the window. */
  jobs_touched: number;
  held_job_ms: number;
  parked_job_ms: number;
  holds: Record<string, number>;
  stages: Array<{ stage: string; role: "impl" | "qa"; runs: number; avg_ms: number; p50_ms: number; first_pass: number | null; time?: TimeSplit }>;
  /** Findings per review round, to see whether reviews converge. */
  reviews: Array<{ stage: string; round: number; reviews: number; wrong: number; misleading: number; minor: number; blocking: number }>;
  /** Integrator runs, per batch stage. */
  integrators: Array<{ stage: string; runs: number; time: TimeSplit }>;
  batches: { opened: number; closed: number; failed: number; avg_size: number };
}

interface RunIv {
  id: number;
  job_id: string;
  stage: string;
  run_id: string;
  attempt: number;
  status: string;
  started_at: number;
  ended_at: number | null;
}

type Ev = { job_id: string | null; ts: number; kind: string; data_json: string };

/**
 * Stage runs whose seat time produced nothing: ended failed / cancelled / gate_failed, blocked and
 * then replaced by another worker, or a QA verdict the environment explains (the job's next
 * preflight on that stage failed). A QA run that found a real defect did its job and is not wasted.
 */
function wastedRuns(runs: RunIv[], events: Ev[], qaStages: Set<string>): Set<number> {
  const out = new Set<number>();
  for (const r of runs) {
    if (r.status === "failed" || r.status === "cancelled" || r.status === "gate_failed") out.add(r.id);
    else if (r.status === "blocked" && runs.some((n) => n.id > r.id && n.job_id === r.job_id && n.stage === r.stage && n.run_id !== r.run_id)) out.add(r.id);
    else if (qaStages.has(r.stage) && (r.status === "product_fail" || r.status === "blocked") && r.ended_at !== null) {
      const ended = r.ended_at;
      const next = events.find((e) => e.job_id === r.job_id && e.ts >= ended && (e.kind === "preflight-pass" || e.kind === "preflight-fail") && JSON.parse(e.data_json).stage === r.stage);
      if (next?.kind === "preflight-fail") out.add(r.id);
    }
  }
  return out;
}

/**
 * Where a stage run nobody closed really ended (older ledgers: reject, gate crash). Only a running job's
 * latest row is live; any other ended by the job's next row, else by the job's last change.
 */
function openRunEnds(runs: RunIv[], ledger: FleetLedger, name: string, now: number): Map<number, number> {
  const ends = new Map<number, number>();
  const nextStart = new Map<string, number>();
  for (const r of [...runs].reverse()) {
    if (r.ended_at === null) {
      const next = nextStart.get(r.job_id);
      const job = next === undefined ? ledger.job(name, r.job_id) : null;
      if (next !== undefined) ends.set(r.id, next);
      else if (job?.status === "running") ends.set(r.id, now);
      else ends.set(r.id, Math.min(job?.updated_at ?? now, now));
    }
    nextStart.set(r.job_id, r.started_at);
  }
  return ends;
}

export function buildReport(ledger: FleetLedger, name: string, sinceMs: number, now = Date.now(), agents?: AgentStore): Report | null {
  const allEvents = ledger.db
    .query("SELECT job_id, ts, kind, data_json FROM fleet_events WHERE pipeline = ? ORDER BY id")
    .all(name) as Array<{ job_id: string | null; ts: number; kind: string; data_json: string }>;
  if (allEvents.length === 0) return null;
  const from = Math.max(now - sinceMs, allEvents[0]?.ts ?? now);
  const w: Iv = [from, now];
  const data = (e: { data_json: string }) => JSON.parse(e.data_json) as Record<string, unknown>;

  // Daemon up intervals: daemon-up … daemon-down (an unclosed one runs to its last heartbeat / now if alive).
  const d = ledger.daemon(name);
  const up: Iv[] = [];
  let open: number | null = null;
  for (const e of allEvents) {
    if (e.kind === "daemon-up") {
      if (open !== null) up.push([open, e.ts]); // crashed without daemon-down
      open = e.ts;
    } else if (e.kind === "daemon-down" && open !== null) {
      up.push([open, e.ts]);
      open = null;
    }
  }
  if (open !== null) up.push([open, d && d.pid > 0 ? now : (d?.heartbeat_at ?? now)]);
  const upMs = unionLen(up, w);

  // Paused: root pause…unpause and provider-outage…provider-recovered.
  const paused: Iv[] = [];
  let pOpen: number | null = null;
  for (const e of allEvents) {
    const op = e.kind === "action" ? (data(e).op as string) : null;
    if ((op === "pause" || e.kind === "provider-outage" || e.kind === "env-pause" || e.kind === "pause-restored") && pOpen === null) pOpen = e.ts;
    if ((op === "unpause" || e.kind === "provider-recovered" || e.kind === "daemon-down") && pOpen !== null) {
      paused.push([pOpen, e.ts]);
      pOpen = null;
    }
  }
  if (pOpen !== null) paused.push([pOpen, now]);

  // Per-job intervals from events: held (hold → next resume/retry/skip/accept/reject/dispatch) and parked (park → unpark/dispatch).
  const held: Iv[] = [];
  const parked: Iv[] = [];
  const holdKinds: Record<string, number> = {};
  const openHold = new Map<string, number>();
  const openPark = new Map<string, number>();
  let jobsDone = 0;
  for (const e of allEvents) {
    const j = e.job_id;
    if (e.kind === "job-done" && e.ts >= from) jobsDone += 1;
    if (!j) continue;
    if (e.kind === "hold") {
      openHold.set(j, e.ts);
      if (e.ts >= from) holdKinds[String(data(e).kind)] = (holdKinds[String(data(e).kind)] ?? 0) + 1;
    } else if ((e.kind === "action" || e.kind === "dispatch") && openHold.has(j)) {
      held.push([openHold.get(j) as number, e.ts]);
      openHold.delete(j);
    }
    if (e.kind === "park") openPark.set(j, e.ts);
    else if ((e.kind === "unpark" || e.kind === "dispatch") && openPark.has(j)) {
      parked.push([openPark.get(j) as number, e.ts]);
      openPark.delete(j);
    }
  }
  for (const t of openHold.values()) held.push([t, now]);
  for (const t of openPark.values()) parked.push([t, now]);

  // Seat time: stage runs by role (from the dispatch events).
  const runs = ledger.db
    .query("SELECT id, job_id, stage, run_id, attempt, status, started_at, ended_at FROM stage_runs WHERE pipeline = ? ORDER BY id")
    .all(name) as RunIv[];
  const qaStages = new Set<string>();
  for (const e of allEvents) {
    if (e.kind === "dispatch" && data(e).role === "qa") qaStages.add(String(data(e).stage));
  }
  const wastedIds = wastedRuns(runs, allEvents, qaStages);
  const openEnd = openRunEnds(runs, ledger, name, now);
  let impl = 0;
  let qa = 0;
  let wasted = 0;
  const byStage = new Map<string, { durs: number[]; first: number; firstPass: number; time?: TimeSplit }>();
  for (const r of runs) {
    const iv: Iv = [r.started_at, r.ended_at ?? openEnd.get(r.id) ?? now];
    if (wastedIds.has(r.id)) wasted += clip(iv, w);
    else if (qaStages.has(r.stage)) qa += clip(iv, w);
    else impl += clip(iv, w);
    if (r.started_at < from || r.ended_at === null) continue;
    const s = byStage.get(r.stage) ?? { durs: [], first: 0, firstPass: 0 };
    s.durs.push(r.ended_at - r.started_at);
    if (agents) s.time = addSplits(s.time ?? NO_TIME, runTimeSplit(agents, r.run_id, r.started_at, r.ended_at));
    if (r.attempt === 0) {
      s.first += 1;
      if (r.status === "passed") s.firstPass += 1;
    }
    byStage.set(r.stage, s);
  }
  // Integrator seat time + freeze from batches.
  const batches = ledger.batches(name);
  // A snapshot batch unfreezes when its build passes; its QA runs on the snapshot, outside the freeze.
  const freeze: Iv[] = batches.filter((b) => !b.scoped).map((b): Iv => [b.opened_at, (b.snapshot_dir ? b.built_at : null) ?? b.closed_at ?? now]);
  const integ: Iv[] = [];
  const integWasted: Iv[] = [];
  const buildStart = new Map<number, number>();
  for (const e of allEvents) {
    const b = Number(data(e).batch);
    if (!Number.isFinite(b)) continue;
    if (e.kind === "batch-build") buildStart.set(b, e.ts);
    else if (["batch-built", "batch-retry", "batch-failed", "provider-interrupted"].includes(e.kind) && buildStart.has(b)) {
      (e.kind === "batch-built" ? integ : integWasted).push([buildStart.get(b) as number, e.ts]);
      buildStart.delete(b);
    }
  }
  for (const t of buildStart.values()) integ.push([t, now]);
  const integrator = sum(integ, w);
  // A failed preflight held a seat, for nothing.
  const failedProbes = allEvents.filter((e) => e.kind === "preflight-fail").map((e): Iv => [e.ts - Number(data(e).ms ?? 0), e.ts]);
  wasted += sum(integWasted, w) + sum(failedProbes, w);

  const seats = d?.seats ?? 1;
  const capacity = seats * upMs;
  const busy = impl + qa + integrator;
  const touched = new Set(allEvents.filter((e) => e.kind === "dispatch" && e.ts >= from && e.job_id).map((e) => e.job_id));
  const wall = now - from;
  const pct = (xs: number[], p: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s[Math.min(s.length - 1, Math.floor(p * s.length))] as number) : 0;
  };
  const inWin = batches.filter((b) => b.opened_at >= from);
  return {
    name,
    window: { from, to: now },
    wall_ms: wall,
    daemon_down_ms: Math.max(0, wall - upMs),
    paused_ms: unionLen(paused, w),
    freeze_ms: unionLen(freeze, w),
    seats,
    seat_ms: { capacity, impl, qa, integrator, wasted, idle: Math.max(0, capacity - busy - wasted) },
    utilization: capacity > 0 ? Math.min(1, busy / capacity) : 0,
    jobs_done: jobsDone,
    per_hour: wall > 0 ? jobsDone / (wall / 3_600_000) : 0,
    per_seat_hour: capacity > 0 ? jobsDone / (capacity / 3_600_000) : 0,
    jobs_touched: touched.size,
    held_job_ms: sum(held, w),
    parked_job_ms: sum(parked, w),
    holds: holdKinds,
    reviews: reviewRounds(allEvents, from),
    stages: [...byStage.entries()].map(([stage, s]) => ({
      stage,
      role: qaStages.has(stage) ? ("qa" as const) : ("impl" as const),
      runs: s.durs.length,
      avg_ms: s.durs.reduce((a, b) => a + b, 0) / Math.max(1, s.durs.length),
      p50_ms: pct(s.durs, 0.5),
      first_pass: s.first ? s.firstPass / s.first : null,
      ...(s.time ? { time: s.time } : {}),
    })),
    integrators: integratorTimes(batches, from, now, agents),
    batches: {
      opened: inWin.length,
      closed: inWin.filter((b) => b.status === "closed").length,
      failed: inWin.filter((b) => b.status === "failed").length,
      avg_size: inWin.length ? inWin.reduce((a, b) => a + (JSON.parse(b.job_ids_json) as string[]).length, 0) / inWin.length : 0,
    },
  };
}

function integratorTimes(batches: BatchRow[], from: number, now: number, agents?: AgentStore): Report["integrators"] {
  if (!agents) return [];
  const out = new Map<string, { stage: string; runs: number; time: TimeSplit }>();
  for (const b of batches) {
    if (!b.run_id || !b.build_started_at || b.opened_at < from) continue;
    const run = agents.getRun(b.run_id);
    const end = run?.ended_at ?? (run ? now : null);
    if (!end) continue;
    const row = out.get(b.stage) ?? { stage: b.stage, runs: 0, time: NO_TIME };
    row.runs += 1;
    row.time = addSplits(row.time, runTimeSplit(agents, b.run_id, b.build_started_at, end));
    out.set(b.stage, row);
  }
  return [...out.values()];
}

const split = (t: TimeSplit) => `  model ${p(t.model_ms, t.wall_ms)} · first-token wait ${p(t.wait_ms, t.wall_ms)} · tools ${p(t.tool_ms, t.wall_ms)}`;

const h = (ms: number) => `${(ms / 3_600_000).toFixed(1)}h`;
const m = (ms: number) => `${Math.round(ms / 60_000)}m`;
const p = (x: number, of: number) => `${of > 0 ? Math.round((100 * x) / of) : 0}%`.padStart(4);

function reviewRounds(events: Array<{ kind: string; ts: number; data_json: string }>, from: number): Report["reviews"] {
  const out = new Map<string, Report["reviews"][number]>();
  for (const e of events) {
    if (e.kind !== "review-findings" || e.ts < from) continue;
    const d = JSON.parse(e.data_json) as { stage: string; round: number; wrong: number; misleading: number; minor: number; blocking: number };
    const key = `${d.stage}#${d.round}`;
    const row = out.get(key) ?? { stage: d.stage, round: d.round, reviews: 0, wrong: 0, misleading: 0, minor: 0, blocking: 0 };
    row.reviews += 1;
    row.wrong += d.wrong;
    row.misleading += d.misleading;
    row.minor += d.minor;
    row.blocking += d.blocking;
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => a.stage.localeCompare(b.stage) || a.round - b.round);
}

export function formatReport(r: Report): string {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const s = r.seat_ms;
  const lines = [
    `fleet ${r.name} report  ${iso(r.window.from)} → ${iso(r.window.to)} UTC  (wall ${h(r.wall_ms)})`,
    "time",
    `  daemon down       ${h(r.daemon_down_ms).padStart(6)} ${p(r.daemon_down_ms, r.wall_ms)}`,
    `  paused            ${h(r.paused_ms).padStart(6)} ${p(r.paused_ms, r.wall_ms)}   (root pause + provider outage)`,
    `  batch freeze      ${h(r.freeze_ms).padStart(6)} ${p(r.freeze_ms, r.wall_ms)}   (build-inputs frozen; reports keep running)`,
    `seats  ${r.seats} × up = ${h(s.capacity)} seat-time, utilization ${Math.round(r.utilization * 100)}% (wasted excluded)`,
    `  implementation    ${h(s.impl).padStart(6)} ${p(s.impl, s.capacity)}`,
    `  QA                ${h(s.qa).padStart(6)} ${p(s.qa, s.capacity)}`,
    `  integrator        ${h(s.integrator).padStart(6)} ${p(s.integrator, s.capacity)}`,
    `  wasted            ${h(s.wasted).padStart(6)} ${p(s.wasted, s.capacity)}   (runs failed / cancelled / replaced by a retry, env failures)`,
    `  idle              ${h(s.idle).padStart(6)} ${p(s.idle, s.capacity)}`,
    `jobs   ${r.jobs_done} done (${r.per_hour.toFixed(2)}/h, ${r.per_seat_hour.toFixed(2)}/seat-h) · held job-time ${h(r.held_job_ms)} · parked job-time ${h(r.parked_job_ms)}`,
    `holds  ${Object.entries(r.holds).map(([k, v]) => `${k}=${v}`).join(" ") || "none"}`,
    `batches ${r.batches.opened} opened · ${r.batches.closed} closed · ${r.batches.failed} failed · avg size ${r.batches.avg_size.toFixed(1)}`,
    "stages",
    ...r.stages.map((st) => `  ${st.stage.padEnd(12)} n=${String(st.runs).padEnd(4)} avg ${m(st.avg_ms).padStart(5)}  p50 ${m(st.p50_ms).padStart(5)}  first-pass ${st.first_pass === null ? "-" : `${Math.round(st.first_pass * 100)}%`}${st.time ? split(st.time) : ""}`),
    ...r.integrators.map((i) => `  ${i.stage.padEnd(12)} n=${String(i.runs).padEnd(4)} avg ${m(i.time.wall_ms / Math.max(1, i.runs)).padStart(5)}  integrator run${split(i.time)}`),
    ...(r.reviews.length ? ["reviews (findings by round)", ...r.reviews.map((x) => `  ${x.stage.padEnd(12)} round ${x.round}  n=${String(x.reviews).padEnd(4)} ${x.wrong} wrong, ${x.misleading} misleading, ${x.minor} minor; ${x.blocking} blocking`)] : []),
  ];
  return lines.join("\n");
}

export function parseSince(s: string | undefined): number {
  const mm = /^(\d+(?:\.\d+)?)([mhd])$/.exec(s ?? "24h");
  if (!mm) throw new Error(`--since must look like 30m / 24h / 7d, got ${s}`);
  return Number(mm[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[mm[2] as "m" | "h" | "d"];
}
