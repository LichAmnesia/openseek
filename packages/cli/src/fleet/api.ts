// Read/act layer shared by `fleet status|jobs|holds|act`, the HTTP API and the
// MCP server (FLEET.md §6.5, §10). Root actions are rows the daemon consumes on
// its next tick; `expectedRev` is an optimistic lock (stale → conflict).

import { pidAlive } from "../agent/status.ts";
import type { CapacityStatus } from "./capacity.ts";
import { type ActionOp, type FleetLedger, JOB_OPS, type JobRow, type JobStatus } from "./ledger.ts";

export const CONTROL_OPS: readonly ActionOp[] = ["pause", "unpause", "reload", "stop", "stop-now", "stop-cancel", "cancel-batch", "reject-batch"];
const STATUSES: JobStatus[] = ["pending", "running", "parked", "batched", "held", "done", "failed"];

export interface Snapshot {
  name: string;
  daemon: {
    pid: number;
    alive: boolean;
    paused: boolean;
    pause_reason: string | null;
    rev: string;
    heartbeat_age_ms: number;
    seats: number;
  } | null;
  counts: Record<JobStatus, number>;
  stages: Record<string, Record<string, number>>;
  batch: { id: number; stage: string; status: string; jobs: string[]; age_ms: number; fingerprint: string | null; frozen: boolean; step: string | null; step_age_ms: number | null; attempt: number; worker: boolean } | null;
  /** Batches in QA on their own snapshot (no freeze). */
  qa_batches: Array<{ id: number; stage: string; jobs: string[]; age_ms: number; fingerprint: string | null; snapshot: string | null }>;
  capacity: CapacityStatus | null;
  holds: Array<{ job: string; kind: string | null; stage: string | null; age_ms: number; rev: number; reason: string | null }>;
}

export function snapshot(ledger: FleetLedger, name: string, now = Date.now()): Snapshot | null {
  const d = ledger.daemon(name);
  const jobs = ledger.jobs(name);
  if (!d && jobs.length === 0) return null;
  const stages: Record<string, Record<string, number>> = {};
  for (const j of jobs) {
    const sr = ledger.latestStageRun(name, j.job_id);
    const key = j.status === "done" ? "(done)" : j.status === "pending" && !sr && j.stage_index === 0 ? "(queued)" : stageName(ledger, name, j, sr?.stage);
    const row = stages[key] ?? {};
    row[j.status] = (row[j.status] ?? 0) + 1;
    stages[key] = row;
  }
  const counts = Object.fromEntries(STATUSES.map((s) => [s, jobs.filter((j) => j.status === s).length])) as Record<JobStatus, number>;
  const b = ledger.activeBatch(name);
  return {
    name,
    daemon: d
      ? {
          pid: d.pid,
          alive: d.pid > 0 && pidAlive(d.pid),
          paused: Boolean(d.paused),
          pause_reason: d.pause_reason,
          rev: d.pipeline_rev,
          heartbeat_age_ms: now - d.heartbeat_at,
          seats: d.seats,
        }
      : null,
    counts,
    stages,
    batch: b ? { id: b.id, stage: b.stage, status: b.status, jobs: JSON.parse(b.job_ids_json) as string[], age_ms: now - b.opened_at, fingerprint: b.fingerprint, frozen: !b.scoped, step: b.status === "building" ? b.step : null, step_age_ms: b.status === "building" && b.step_at ? now - b.step_at : null, attempt: b.attempts + 1, worker: b.run_id !== null } : null,
    qa_batches: ledger.snapshotQaBatches(name).map((q) => ({
      id: q.id,
      stage: q.stage,
      jobs: JSON.parse(q.job_ids_json) as string[],
      age_ms: now - (q.built_at ?? q.opened_at),
      fingerprint: q.fingerprint,
      snapshot: q.snapshot_dir,
    })),
    capacity: d?.capacity_json ? (JSON.parse(d.capacity_json) as CapacityStatus) : null,
    holds: jobs
      .filter((j) => j.status === "held")
      .sort((x, y) => (x.held_at ?? 0) - (y.held_at ?? 0))
      .map((h) => ({
        job: h.job_id,
        kind: h.hold_kind,
        stage: stageName(ledger, name, h),
        age_ms: now - (h.held_at ?? now),
        rev: h.rev,
        reason: h.hold_reason,
      })),
  };
}

/** Stage id for a job: from its latest stage run when it matches the index, else "#index". */
function stageName(ledger: FleetLedger, name: string, j: JobRow, fromRun?: string): string {
  const evs = ledger.events(name, j.job_id, 20);
  for (const e of evs) {
    if (e.kind === "advance" || e.kind === "dispatch" || e.kind === "park" || e.kind === "hold") {
      const data = JSON.parse(e.data_json) as { to?: string; stage?: string };
      const s = e.kind === "advance" ? data.to : data.stage;
      if (s) return s;
    }
  }
  return fromRun ?? `#${j.stage_index}`;
}

export function jobDetail(ledger: FleetLedger, name: string, jobId: string) {
  const job = ledger.job(name, jobId);
  if (!job) return null;
  return {
    job: { ...job, vars: JSON.parse(job.vars_json) as unknown },
    stage_runs: ledger.stageRuns(name, jobId),
    events: ledger.events(name, jobId, 100).reverse().map((e) => ({ ...e, data: JSON.parse(e.data_json) as unknown })),
  };
}

export type ActOutcome =
  | { ok: true; action_id: number; result: string | null }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Queue a root action; with waitMs > 0, poll until the daemon consumed it and return its result. */
export async function act(
  ledger: FleetLedger,
  name: string,
  input: { job?: string | null; op: string; note?: string | null; expected_rev?: number | null; waitMs?: number },
): Promise<ActOutcome> {
  const op = input.op as ActionOp;
  const jobOp = JOB_OPS.includes(op);
  if (!jobOp && !CONTROL_OPS.includes(op)) return { ok: false, status: 400, error: `unknown op ${input.op} (job ops: ${JOB_OPS.join("|")}; control: ${CONTROL_OPS.join("|")})` };
  let jobId: string | null = null;
  if (jobOp) {
    if (!input.job) return { ok: false, status: 400, error: `op ${op} needs a job` };
    const job = ledger.job(name, input.job);
    if (!job) return { ok: false, status: 404, error: `no job ${input.job} in ${name}` };
    if (typeof input.expected_rev === "number" && input.expected_rev !== job.rev) {
      return { ok: false, status: 409, error: `conflict: job rev is ${job.rev}, you expected ${input.expected_rev} — re-read the job` };
    }
    jobId = job.job_id;
  }
  const id = ledger.addAction(name, op, jobId, input.note ?? null, Date.now(), typeof input.expected_rev === "number" ? input.expected_rev : null);
  const deadline = Date.now() + (input.waitMs ?? 0);
  for (;;) {
    const a = ledger.action(id);
    if (a?.consumed_at) {
      if (a.result?.startsWith("conflict:")) return { ok: false, status: 409, error: a.result };
      return { ok: true, action_id: id, result: a.result };
    }
    if (Date.now() >= deadline) return { ok: true, action_id: id, result: null };
    await Bun.sleep(250);
  }
}

export function formatSnapshot(s: Snapshot, fmtAge: (ms: number) => string): string {
  const d = s.daemon;
  const c = s.counts;
  const state = d?.alive ? (d.paused ? `PAUSED (${d.pause_reason})` : "running") : "daemon down";
  const cap = s.capacity;
  const seats = cap && cap.seats !== cap.configured ? `${cap.seats} (configured ${cap.configured})` : `${d?.seats ?? "?"}`;
  const lines = [
    `fleet ${s.name}  ${state}  pid=${d?.pid ?? "-"}  rev=${d?.rev ?? "-"}  seats ${c.running + (s.batch?.status === "building" && s.batch.worker ? 1 : 0)}/${seats}  heartbeat ${d ? fmtAge(d.heartbeat_age_ms) : "-"} ago`,
    `  jobs: ${c.done} done · ${c.running} running · ${c.pending} pending · ${c.parked} parked · ${c.batched} batched · ${c.held} held · ${c.failed} failed  (of ${Object.values(c).reduce((a, b) => a + b, 0)})`,
  ];
  if (s.batch) lines.push(`  batch #${s.batch.id} ${s.batch.stage} ${s.batch.status}${s.batch.step ? `/${s.batch.step} ${fmtAge(s.batch.step_age_ms ?? 0)} of` : ""} ${fmtAge(s.batch.age_ms)}${s.batch.attempt > 1 ? ` attempt ${s.batch.attempt}` : ""}: ${s.batch.jobs.join(" ")}${s.batch.fingerprint ? `  build=${s.batch.fingerprint.slice(0, 16)}` : ""}${s.batch.frozen ? "  (build-inputs frozen)" : ""}`);
  for (const q of s.qa_batches) lines.push(`  batch #${q.id} ${q.stage} qa ${fmtAge(q.age_ms)}: ${q.jobs.join(" ")}${q.fingerprint ? `  build=${q.fingerprint.slice(0, 16)}` : ""}  snapshot=${q.snapshot}`);
  if (cap && d?.alive) lines.push(...formatCapacity(cap));
  for (const [stage, cnt] of Object.entries(s.stages)) lines.push(`  ${stage.padEnd(14)} ${Object.entries(cnt).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  if (s.holds.length) {
    lines.push("  holds (oldest first):");
    for (const h of s.holds) lines.push(`    ${h.job.padEnd(14)} ${String(h.kind).padEnd(13)} ${fmtAge(h.age_ms).padStart(5)}  rev=${h.rev}  ${(h.reason ?? "").split("\n")[0]?.slice(0, 100)}`);
  }
  return lines.join("\n");
}

function formatCapacity(cap: CapacityStatus): string[] {
  const out: string[] = [];
  const m = cap.metrics;
  if (cap.metrics_failing) out.push("  model: metrics unavailable (seats unchanged)");
  else if (m) out.push(`  model: kv ${m.kv === null ? "?" : `${Math.round(m.kv * 100)}%`} · waiting ${m.waiting} · running ${m.running}`);
  if (cap.endpoint && (cap.endpoint_cap || cap.endpoint_holders.length > 0)) {
    const total = cap.endpoint_holders.reduce((a, h) => a + h.workers, 0);
    const who = cap.endpoint_holders.map((h) => `${h.owner}=${h.workers}`).join(" ");
    out.push(`  endpoint ${cap.endpoint}: ${total}${cap.endpoint_cap ? `/${cap.endpoint_cap}` : ""} workers${who ? ` (${who})` : ""}`);
  }
  return out;
}
