// Fleet ledger (FLEET.md §7, v1 subset): one SQLite file, single writer (the
// daemon's scheduler). CLI root actions are rows in `actions` that the
// scheduler consumes on its next tick — no request files, no file surgery.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { addColumn, initSqlite } from "../agent/store.ts";

/** parked = frozen by a batch (seat released, session kept); batched = waiting on its batch's integrator. */
export type JobStatus = "pending" | "running" | "parked" | "batched" | "held" | "done" | "failed";
export type HoldKind =
  | "gate_failed"
  | "blocked"
  | "worker_failed"
  | "run_failed"
  | "product_fail"
  | "cancelled"
  | "batch_failed"
  | "uncertain"
  /** Stage preflight failed: the environment is broken, no worker ran. */
  | "env_failed"
  /** The worker's stuck detector fired again after one fresh retry. */
  | "stuck";
export type ActionOp = "resume" | "retry" | "skip" | "accept" | "reject" | "pause" | "unpause" | "reload" | "stop" | "stop-now" | "stop-cancel" | "cancel-batch" | "reject-batch";

export const JOB_OPS: readonly ActionOp[] = ["resume", "retry", "skip", "accept", "reject"];

export interface JobRow {
  pipeline: string;
  job_id: string;
  ord: number;
  vars_json: string;
  stage_index: number;
  status: JobStatus;
  impl_run_id: string | null;
  /** Latest run of a writing stage, on any model. impl_run_id is the thread to carry on; this is who wrote the work. */
  writer_run_id: string | null;
  attempts: number;
  repairs: number;
  hold_kind: HoldKind | null;
  hold_reason: string | null;
  held_at: number | null;
  next_note: string | null;
  fresh_next: number;
  last_summary: string | null;
  rev: number;
  created_at: number;
  updated_at: number;
  /** Batch the job belongs to while it is between the batch stage and the end of its QA segment. */
  batch_id: number | null;
  /** When the job reached its batch stage. */
  ready_at: number | null;
  /** Not dispatched before this time (provider-outage cooldown). */
  not_before: number | null;
  /** Provider-outage interruptions (not counted as attempts). */
  outages: number;
  /** Root rejected the job while it ran: why. The job stays `running`, and counted, until its worker is gone. */
  reject_note: string | null;
}

export type BatchStatus = "draining" | "building" | "qa" | "closed" | "failed";

export interface BatchRow {
  id: number;
  /** What the building batch is doing now (integrator / snapshot / gate / fingerprint). */
  step: string | null;
  step_at: number | null;
  /** 1 = built from `ownedPaths`: no freeze and no drain, whatever the pipeline says after a reload. */
  scoped: number;
  pipeline: string;
  stage: string;
  stage_index: number;
  job_ids_json: string;
  status: BatchStatus;
  run_id: string | null;
  attempts: number;
  fingerprint: string | null;
  summary: string | null;
  gate_output: string | null;
  opened_at: number;
  built_at: number | null;
  closed_at: number | null;
  /** Note for the next integrator attempt (gate output / failure reason). */
  note: string | null;
  /** Next integrator attempt starts a fresh worker instead of continuing the last one. */
  fresh_next: number;
  /** Integrator not relaunched before this time (provider-outage cooldown). */
  not_before: number | null;
  /** Deleted-files guard baseline for the current integrator attempt (JSON DeleteState; null = unguarded). */
  delete_base_json: string | null;
  /** Snapshot builds: the pipeline cwd inside the batch's snapshot worktree (gate / fingerprint / {{batch.snapshot}}). */
  snapshot_dir: string | null;
  /** Snapshot builds: the worktree root that `git worktree remove` takes. */
  snapshot_root: string | null;
  snapshot_commit: string | null;
  /** Provider-outage interruptions of this batch's integrator (not counted as attempts). */
  outages: number;
  /** When the current integrator attempt started: the delete guard's window for it. */
  build_started_at: number | null;
  /** The ended batch's snapshotTeardown has run (its preview is stopped). */
  snapshot_teardown_at: number | null;
  /** The ended batch's worktree is gone. */
  snapshot_retired_at: number | null;
}

/** A daemon-owned Chrome (browser.ts). run_id is null until the worker that uses it is launched. */
export interface BrowserRow {
  id: number;
  pipeline: string;
  job_id: string;
  run_id: string | null;
  pid: number;
  user_data_dir: string;
  cdp_url: string | null;
  started_at: number;
}

/** A stage preflight running right now: what `fleet stop` shows. Written by the daemon, read from any process. */
export interface ProbeRow {
  pipeline: string;
  job_id: string;
  stage: string;
  started_at: number;
  timeout_ms: number;
}

export interface StageRunRow {
  id: number;
  pipeline: string;
  job_id: string;
  stage: string;
  attempt: number;
  run_id: string;
  status: "dispatched" | "passed" | "gate_failed" | "blocked" | "failed" | "cancelled" | "product_fail";
  started_at: number;
  ended_at: number | null;
  summary: string | null;
  gate_output: string | null;
  /** Deleted-files guard baseline taken at dispatch (JSON DeleteState; null = unguarded). */
  delete_base_json: string | null;
}

export interface ActionRow {
  id: number;
  pipeline: string;
  job_id: string | null;
  op: ActionOp;
  note: string | null;
  created_at: number;
  consumed_at: number | null;
  result: string | null;
  /** Optimistic lock: apply only if the job's rev still equals this. */
  expected_rev: number | null;
}

export interface DaemonRow {
  pipeline: string;
  pid: number;
  started_at: number;
  heartbeat_at: number;
  paused: number;
  pause_reason: string | null;
  pipeline_path: string;
  pipeline_rev: string;
  seats: number;
  /** JSON CapacityStatus (capacity.ts): effective seats, last metrics, endpoint usage. */
  capacity_json?: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  pipeline TEXT NOT NULL, job_id TEXT NOT NULL, ord INTEGER NOT NULL, vars_json TEXT NOT NULL,
  stage_index INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
  impl_run_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, repairs INTEGER NOT NULL DEFAULT 0,
  hold_kind TEXT, hold_reason TEXT, held_at INTEGER, next_note TEXT, fresh_next INTEGER NOT NULL DEFAULT 0,
  last_summary TEXT, rev INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (pipeline, job_id)
);
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pipeline TEXT NOT NULL, job_id TEXT NOT NULL, stage TEXT NOT NULL,
  attempt INTEGER NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL,
  ended_at INTEGER, summary TEXT, gate_output TEXT
);
CREATE INDEX IF NOT EXISTS stage_runs_job ON stage_runs(pipeline, job_id, id);
CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pipeline TEXT NOT NULL, job_id TEXT, op TEXT NOT NULL, note TEXT,
  created_at INTEGER NOT NULL, consumed_at INTEGER, result TEXT
);
CREATE TABLE IF NOT EXISTS fleet_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pipeline TEXT NOT NULL, job_id TEXT, ts INTEGER NOT NULL,
  kind TEXT NOT NULL, data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pipeline TEXT NOT NULL, stage TEXT NOT NULL, stage_index INTEGER NOT NULL,
  job_ids_json TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT, summary TEXT, gate_output TEXT, opened_at INTEGER NOT NULL, built_at INTEGER, closed_at INTEGER, note TEXT,
  fresh_next INTEGER NOT NULL DEFAULT 0, not_before INTEGER
);
CREATE INDEX IF NOT EXISTS batches_status ON batches(pipeline, status);
CREATE TABLE IF NOT EXISTS daemons (
  pipeline TEXT PRIMARY KEY, pid INTEGER NOT NULL, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, pipeline_path TEXT NOT NULL, pipeline_rev TEXT NOT NULL,
  seats INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS browsers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pipeline TEXT NOT NULL, job_id TEXT NOT NULL, run_id TEXT,
  pid INTEGER NOT NULL, user_data_dir TEXT NOT NULL, cdp_url TEXT, started_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS probes (
  pipeline TEXT NOT NULL, job_id TEXT NOT NULL, stage TEXT NOT NULL, started_at INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL, PRIMARY KEY (pipeline, job_id)
);
CREATE TABLE IF NOT EXISTS endpoint_workers (
  endpoint TEXT NOT NULL, owner TEXT NOT NULL, workers INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (endpoint, owner)
);`;

export function defaultFleetPath(): string {
  return process.env.OPENSEEK_FLEET_DB ?? join(homedir(), ".openseek", "fleet.sqlite");
}

type JobPatch = Partial<Omit<JobRow, "pipeline" | "job_id">>;

export class FleetLedger {
  readonly db: Database;

  constructor(path: string = defaultFleetPath()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    initSqlite(this.db, SCHEMA);
    // Ledgers created before batches (v1) get the new columns.
    addColumn(this.db, "jobs", "batch_id", "INTEGER");
    addColumn(this.db, "jobs", "ready_at", "INTEGER");
    addColumn(this.db, "jobs", "not_before", "INTEGER");
    addColumn(this.db, "jobs", "outages", "INTEGER NOT NULL DEFAULT 0");
    addColumn(this.db, "jobs", "reject_note", "TEXT");
    addColumn(this.db, "jobs", "writer_run_id", "TEXT");
    addColumn(this.db, "actions", "expected_rev", "INTEGER");
    addColumn(this.db, "batches", "scoped", "INTEGER NOT NULL DEFAULT 0");
    addColumn(this.db, "batches", "step", "TEXT");
    addColumn(this.db, "batches", "step_at", "INTEGER");
    addColumn(this.db, "batches", "snapshot_dir", "TEXT");
    addColumn(this.db, "batches", "snapshot_root", "TEXT");
    addColumn(this.db, "batches", "snapshot_commit", "TEXT");
    addColumn(this.db, "daemons", "capacity_json", "TEXT");
    addColumn(this.db, "stage_runs", "delete_base_json", "TEXT");
    addColumn(this.db, "batches", "delete_base_json", "TEXT");
    addColumn(this.db, "batches", "outages", "INTEGER NOT NULL DEFAULT 0");
    addColumn(this.db, "batches", "build_started_at", "INTEGER");
    addColumn(this.db, "batches", "snapshot_teardown_at", "INTEGER");
    addColumn(this.db, "batches", "snapshot_retired_at", "INTEGER");
  }

  close(): void {
    this.db.close();
  }

  /** Insert jobs that are not in the ledger yet; existing rows are never touched. */
  seedJobs(pipeline: string, jobs: Array<{ id: string } & Record<string, unknown>>, now = Date.now()): number {
    const q = this.db.query(
      "INSERT OR IGNORE INTO jobs (pipeline, job_id, ord, vars_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let added = 0;
    jobs.forEach((j, i) => {
      added += q.run(pipeline, j.id, i, JSON.stringify(j), now, now).changes;
    });
    return added;
  }

  job(pipeline: string, jobId: string): JobRow | null {
    return (this.db.query("SELECT * FROM jobs WHERE pipeline = ? AND job_id = ?").get(pipeline, jobId) as JobRow | null) ?? null;
  }

  jobs(pipeline: string, status?: JobStatus): JobRow[] {
    return status
      ? (this.db.query("SELECT * FROM jobs WHERE pipeline = ? AND status = ? ORDER BY ord").all(pipeline, status) as JobRow[])
      : (this.db.query("SELECT * FROM jobs WHERE pipeline = ? ORDER BY ord").all(pipeline) as JobRow[]);
  }

  updateJob(pipeline: string, jobId: string, patch: JobPatch, now = Date.now()): void {
    const keys = Object.keys(patch) as (keyof JobPatch)[];
    const sets = keys.map((k) => `${k} = ?`).concat("updated_at = ?", "rev = rev + 1");
    const vals = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE pipeline = ? AND job_id = ?`).run(...vals, now, pipeline, jobId);
  }

  addStageRun(r: Omit<StageRunRow, "id" | "ended_at" | "summary" | "gate_output" | "delete_base_json"> & { delete_base_json?: string | null }): number {
    return Number(
      this.db
        .query("INSERT INTO stage_runs (pipeline, job_id, stage, attempt, run_id, status, started_at, delete_base_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(r.pipeline, r.job_id, r.stage, r.attempt, r.run_id, r.status, r.started_at, r.delete_base_json ?? null).lastInsertRowid,
    );
  }

  /**
   * Other jobs' stage runs whose time window overlaps [from, to]. A row with no end only counts while it is
   * live: the latest of a running job. Older ledgers have rows nothing ever closed.
   */
  overlappingStageRuns(pipeline: string, exceptJob: string, from: number, to: number): StageRunRow[] {
    return this.db
      .query(
        `SELECT sr.* FROM stage_runs sr WHERE sr.pipeline = ? AND sr.job_id != ? AND sr.started_at <= ? AND (
           sr.ended_at >= ? OR (sr.ended_at IS NULL
             AND sr.id = (SELECT MAX(x.id) FROM stage_runs x WHERE x.pipeline = sr.pipeline AND x.job_id = sr.job_id)
             AND EXISTS (SELECT 1 FROM jobs j WHERE j.pipeline = sr.pipeline AND j.job_id = sr.job_id AND j.status = 'running'))
         ) ORDER BY sr.id`,
      )
      .all(pipeline, exceptJob, to, from) as StageRunRow[];
  }

  /** Batches whose integrator ran during [from, to]: from its start until the build was done or the batch ended. */
  overlappingIntegrators(pipeline: string, exceptBatch: number | null, from: number, to: number): BatchRow[] {
    return this.db
      .query(
        `SELECT * FROM batches WHERE pipeline = ? AND run_id IS NOT NULL AND id != ?
           AND COALESCE(build_started_at, opened_at) <= ? AND (COALESCE(built_at, closed_at) IS NULL OR COALESCE(built_at, closed_at) >= ?) ORDER BY id`,
      )
      .all(pipeline, exceptBatch ?? -1, to, from) as BatchRow[];
  }

  latestStageRun(pipeline: string, jobId: string): StageRunRow | null {
    return (
      (this.db
        .query("SELECT * FROM stage_runs WHERE pipeline = ? AND job_id = ? ORDER BY id DESC LIMIT 1")
        .get(pipeline, jobId) as StageRunRow | null) ?? null
    );
  }

  stageRuns(pipeline: string, jobId: string): StageRunRow[] {
    return this.db.query("SELECT * FROM stage_runs WHERE pipeline = ? AND job_id = ? ORDER BY id").all(pipeline, jobId) as StageRunRow[];
  }

  finishStageRun(id: number, patch: Pick<StageRunRow, "status"> & Partial<Pick<StageRunRow, "summary" | "gate_output">>, now = Date.now()): void {
    this.db
      .query("UPDATE stage_runs SET status = ?, summary = ?, gate_output = ?, ended_at = ? WHERE id = ?")
      .run(patch.status, patch.summary ?? null, patch.gate_output ?? null, now, id);
  }

  addBatch(b: Pick<BatchRow, "pipeline" | "stage" | "stage_index" | "job_ids_json" | "status" | "opened_at"> & { scoped?: number }): number {
    return Number(
      this.db
        .query("INSERT INTO batches (pipeline, stage, stage_index, job_ids_json, status, opened_at, scoped) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(b.pipeline, b.stage, b.stage_index, b.job_ids_json, b.status, b.opened_at, b.scoped ?? 0).lastInsertRowid,
    );
  }

  batch(id: number): BatchRow | null {
    return (this.db.query("SELECT * FROM batches WHERE id = ?").get(id) as BatchRow | null) ?? null;
  }

  /**
   * The batch holding the freeze (draining / building, or in QA on an in-place build), if any — at
   * most one per pipeline. A snapshot batch in QA does not count: its build is safe in its own worktree.
   */
  activeBatch(pipeline: string): BatchRow | null {
    return (
      (this.db
        .query("SELECT * FROM batches WHERE pipeline = ? AND (status IN ('draining','building') OR (status = 'qa' AND snapshot_dir IS NULL)) ORDER BY id LIMIT 1")
        .get(pipeline) as BatchRow | null) ?? null
    );
  }

  /** Batches in QA on their own snapshot; several can coexist, each with its own build. */
  snapshotQaBatches(pipeline: string): BatchRow[] {
    return this.db.query("SELECT * FROM batches WHERE pipeline = ? AND status = 'qa' AND snapshot_dir IS NOT NULL ORDER BY id").all(pipeline) as BatchRow[];
  }

  /** Ended batches whose snapshot is not retired yet: cleanup still to do, or a worktree kept for inspection. */
  endedSnapshots(pipeline: string): BatchRow[] {
    return this.db
      .query("SELECT * FROM batches WHERE pipeline = ? AND status IN ('closed','failed') AND snapshot_root IS NOT NULL AND snapshot_retired_at IS NULL ORDER BY id")
      .all(pipeline) as BatchRow[];
  }

  addBrowser(b: Pick<BrowserRow, "pipeline" | "job_id" | "pid" | "user_data_dir" | "started_at">): number {
    return Number(
      this.db
        .query("INSERT INTO browsers (pipeline, job_id, pid, user_data_dir, started_at) VALUES (?, ?, ?, ?, ?)")
        .run(b.pipeline, b.job_id, b.pid, b.user_data_dir, b.started_at).lastInsertRowid,
    );
  }

  browsers(pipeline: string): BrowserRow[] {
    return this.db.query("SELECT * FROM browsers WHERE pipeline = ? ORDER BY id").all(pipeline) as BrowserRow[];
  }

  updateBrowser(id: number, patch: Partial<Pick<BrowserRow, "run_id" | "cdp_url">>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return;
    const vals = keys.map((k) => patch[k] ?? null);
    this.db.query(`UPDATE browsers SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...vals, id);
  }

  deleteBrowser(id: number): void {
    this.db.query("DELETE FROM browsers WHERE id = ?").run(id);
  }

  addProbe(pipeline: string, jobId: string, stage: string, startedAt: number, timeoutMs: number): void {
    this.db.query("INSERT OR REPLACE INTO probes (pipeline, job_id, stage, started_at, timeout_ms) VALUES (?, ?, ?, ?, ?)").run(pipeline, jobId, stage, startedAt, timeoutMs);
  }

  deleteProbe(pipeline: string, jobId: string): void {
    this.db.query("DELETE FROM probes WHERE pipeline = ? AND job_id = ?").run(pipeline, jobId);
  }

  /** A daemon's probes die with it. */
  clearProbes(pipeline: string): void {
    this.db.query("DELETE FROM probes WHERE pipeline = ?").run(pipeline);
  }

  probes(pipeline: string): ProbeRow[] {
    return this.db.query("SELECT * FROM probes WHERE pipeline = ? ORDER BY started_at, job_id").all(pipeline) as ProbeRow[];
  }

  batches(pipeline: string): BatchRow[] {
    return this.db.query("SELECT * FROM batches WHERE pipeline = ? ORDER BY id").all(pipeline) as BatchRow[];
  }

  updateBatch(id: number, patch: Partial<Omit<BatchRow, "id" | "pipeline">>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return;
    const vals = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.query(`UPDATE batches SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...vals, id);
  }

  addAction(pipeline: string, op: ActionOp, jobId: string | null, note: string | null, now = Date.now(), expectedRev: number | null = null): number {
    return Number(
      this.db
        .query("INSERT INTO actions (pipeline, job_id, op, note, created_at, expected_rev) VALUES (?, ?, ?, ?, ?, ?)")
        .run(pipeline, jobId, op, note, now, expectedRev).lastInsertRowid,
    );
  }

  action(id: number): ActionRow | null {
    return (this.db.query("SELECT * FROM actions WHERE id = ?").get(id) as ActionRow | null) ?? null;
  }

  pendingActions(pipeline: string): ActionRow[] {
    return this.db.query("SELECT * FROM actions WHERE pipeline = ? AND consumed_at IS NULL ORDER BY id").all(pipeline) as ActionRow[];
  }

  consumeAction(id: number, result: string, now = Date.now()): void {
    this.db.query("UPDATE actions SET consumed_at = ?, result = ? WHERE id = ?").run(now, result, id);
  }

  event(pipeline: string, jobId: string | null, kind: string, data: unknown, now = Date.now()): void {
    this.db
      .query("INSERT INTO fleet_events (pipeline, job_id, ts, kind, data_json) VALUES (?, ?, ?, ?, ?)")
      .run(pipeline, jobId, now, kind, JSON.stringify(data ?? null));
  }

  events(pipeline: string, jobId?: string, limit = 50): Array<{ id: number; job_id: string | null; ts: number; kind: string; data_json: string }> {
    return (jobId
      ? this.db.query("SELECT * FROM fleet_events WHERE pipeline = ? AND job_id = ? ORDER BY id DESC LIMIT ?").all(pipeline, jobId, limit)
      : this.db.query("SELECT * FROM fleet_events WHERE pipeline = ? ORDER BY id DESC LIMIT ?").all(pipeline, limit)) as Array<{
      id: number;
      job_id: string | null;
      ts: number;
      kind: string;
      data_json: string;
    }>;
  }

  daemon(pipeline: string): DaemonRow | null {
    return (this.db.query("SELECT * FROM daemons WHERE pipeline = ?").get(pipeline) as DaemonRow | null) ?? null;
  }

  daemons(): DaemonRow[] {
    return this.db.query("SELECT * FROM daemons ORDER BY started_at DESC").all() as DaemonRow[];
  }

  upsertDaemon(d: DaemonRow): void {
    this.db
      .query(
        `INSERT INTO daemons (pipeline, pid, started_at, heartbeat_at, paused, pause_reason, pipeline_path, pipeline_rev, seats)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pipeline) DO UPDATE SET pid = excluded.pid, started_at = excluded.started_at,
           heartbeat_at = excluded.heartbeat_at, paused = excluded.paused, pause_reason = excluded.pause_reason,
           pipeline_path = excluded.pipeline_path, pipeline_rev = excluded.pipeline_rev, seats = excluded.seats`,
      )
      .run(d.pipeline, d.pid, d.started_at, d.heartbeat_at, d.paused, d.pause_reason, d.pipeline_path, d.pipeline_rev, d.seats);
  }

  updateDaemon(pipeline: string, patch: Partial<Omit<DaemonRow, "pipeline">>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return;
    const vals = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.query(`UPDATE daemons SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE pipeline = ?`).run(...vals, pipeline);
  }
}
