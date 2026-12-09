// Fleet scheduler (FLEET.md §6). Each tick: consume root actions → harvest
// finished agent runs (gate / retry / hold / advance) → harvest the open batch
// → detect provider outage → plan batches → dispatch into free seats. All
// state lives in the ledger and the agent store, so a restarted daemon simply
// resumes from them.
//
// Batches (§6.2): jobs that reach a batch stage wait as `pending` with
// ready_at; a batch opens when `min` are ready, or after `maxWait` (a lone job
// only when nothing upstream can still arrive). Opening freezes build-inputs:
// no new build-inputs stage starts (pending ones are `parked`, seat released),
// already-running ones drain — never "wait for every job to settle", which
// starved OB314. Then ONE fresh integrator worker builds the batch; its jobs
// advance into their reports/QA segment on that build (fingerprint re-checked
// when each QA passes). The freeze lifts when every job has left the segment.
// With `batch.snapshot` (snapshot.ts) the gate builds in the batch's own worktree
// and the freeze lifts as soon as gate + fingerprint pass; QA runs on the snapshot.

import { CONTEXT_OVERFLOW } from "../agent/context.ts";
import { deriveStatus } from "../agent/status.ts";
import type { AgentStore, NewRun, RunPolicy, RunRow } from "../agent/store.ts";
import { runPolicy, TERMINAL } from "../agent/store.ts";
import { BrowserPool, type BrowserLauncher } from "./browser.ts";
import { type Admission, CAPACITY_POLL_KEY, CapacityGate, fetchMetrics, type MetricsFetcher } from "./capacity.ts";
import { checkDeletes, deleteBaseline, deleteHoldReason, isDeleteHold } from "./delete-guard.ts";
import { fingerprintEnv, fleetEnv } from "./env.ts";
import type { GateRunner } from "./gate.ts";
import { BatchSnapshots, type SnapshotOps } from "./snapshot.ts";
import type { ActionRow, BatchRow, FleetLedger, HoldKind, JobRow, StageRunRow } from "./ledger.ts";
import {
  batchCfg,
  freshContext,
  jobOwnedPaths,
  type JobDef,
  type LoadedPipeline,
  render,
  type StageDef,
  stageRole,
  stagePolicy,
  stageWrites,
  type TemplateCtx,
  offEndpoint,
} from "./pipeline.ts";
import { blockingFindings, DEFAULT_REVIEW_REPAIRS, parseFindings, repairSheet, REVIEW_SUFFIX, severityCounts } from "./review.ts";
import { DEFAULT_ENV_FAIL_PAUSE, Preflights } from "./preflight.ts";
import { isRepeatStuck, type RunContext, sameContext, samePolicy, STUCK_ERROR, stuckNote, threadTokens } from "./run-rules.ts";
import type { FleetVerdicts } from "./verification.ts";
import { isNativeProvider } from "../agent/native/index.ts";

export interface Launcher {
  agents: AgentStore;
  /** Create a run and start its worker; returns the run id. */
  newRun(input: NewRun): string;
  /** Append a user turn to a finished run and restart its worker. */
  continueRun(runId: string, text: string): void;
  /** Ask a run's worker to stop; the run turns terminal once it is really gone. Throws if it cannot be signalled. */
  cancel(runId: string): void;
  /** Mark a run whose worker vanished as failed. */
  reap(row: RunRow): RunRow;
  /** End a run whose tool has made no progress for STALL_TOOL_MS. */
  killStalled(row: RunRow, error: string): RunRow;
}

/** Snapshot the work tree in `cwd` onto `ref`; resolves to the new commit sha. */
export type BackupFn = (cwd: string, ref: string, message: string) => Promise<string>;

export interface SchedulerDeps {
  ledger: FleetLedger;
  launcher: Launcher;
  runGate: GateRunner;
  now?: () => number;
  /** Called once per new hold (webhook / desktop notification). */
  notify?: (job: JobRow, kind: HoldKind, reason: string) => void;
  /** Pipeline re-loader for `fleet reload`. */
  reload?: () => Promise<LoadedPipeline>;
  gateTimeoutMs?: number;
  /** Used when the pipeline sets backupRef. */
  backup?: BackupFn;
  /** Cooldown before a job interrupted by a provider outage is re-dispatched. Default 60 s. */
  outageCooldownMs?: number;
  /** Used by batch stages with `snapshot: true`. */
  snapshot?: SnapshotOps;
  /** Used by stages with `browser: true`. */
  browser?: BrowserLauncher;
  /** /metrics reader for pipeline.capacity. Default: HTTP GET. */
  fetchMetrics?: MetricsFetcher;
  /** Provider base URL of the workers: the registry key behind maxEndpointWorkers. */
  endpoint?: string;
  /** Sends each deterministic verdict to osp. */
  verdicts?: FleetVerdicts;
}

interface Result {
  findings?: unknown;
  status: "done" | "blocked" | "failed";
  summary: string;
  details?: string;
  submitted: boolean;
}

const QA_SUFFIX =
  "\n\nYou are the independent QA for this stage. Verify the work yourself (run it, test it). " +
  "Call submit_result with status=done only if it passes; otherwise status=failed with the concrete failures in details.";

const OUTAGE_NOTE =
  "Your previous turn was cut off by a model-provider outage (not your fault). Continue the task from where you left off.";

/**
 * Errors the agent worker records for provider-side failures after its own backoff ran out.
 * `timeout: run budget…` is the run's own work budget running out (queue wait already excluded), a
 * real over-run that spends an attempt; other `timeout: <msg>` are model-request timeouts.
 */
const PROVIDER_ERROR = /^(rate_limit|provider|network):|^timeout:(?! run budget)/;
const CONTEXT_NOTE =
  "The previous session for this job ran out of model context and was closed. You are starting fresh: read only what you need " +
  "(the spec and your own files), keep file reads targeted, and finish this stage.";
const DEFAULT_MAX_CARRY_TOKENS = 120_000;
const MAX_OUTAGES = 30;
/** What leaving a hold clears. */
const CLEAR_HOLD = { hold_kind: null, hold_reason: null, held_at: null, attempts: 0, not_before: null, outages: 0 } as const;

export class Scheduler {
  pipeline: LoadedPipeline;
  paused = false;
  pauseReason: string | null = null;
  stopRequested = false;
  /** Root asked the daemon to leave without waiting: workers keep running, the next `fleet up` adopts them. */
  exitNow = false;
  private readonly startedAt: number;
  private readonly gates = new Map<string, Promise<void>>();
  private providerFails: number[] = [];
  private outageUntil = 0;
  private outageBackoffMs = 60_000;
  private lastProviderFail = 0;
  private backupChain: Promise<void> = Promise.resolve();
  private backupsPending = 0;
  private readonly browsers: BrowserPool | null;
  private readonly cap: CapacityGate;
  private readonly snapshots: BatchSnapshots;
  private readonly preflights: Preflights;
  /** A cancelled batch's integrator that has not exited yet: no new batch opens over it. */
  private cancellingIntegrator: string | null = null;
  /** The same for a cancelled batch's `run` command, which is left to finish. */
  private cancellingCommand: string | null = null;

  constructor(
    pipeline: LoadedPipeline,
    private readonly deps: SchedulerDeps,
  ) {
    this.pipeline = pipeline;
    this.startedAt = this.now();
    const track = (key: string, work: Promise<void>) => {
      this.gates.set(key, work.finally(() => this.gates.delete(key)));
    };
    this.browsers = deps.browser
      ? new BrowserPool({
          ledger: deps.ledger,
          launcher: deps.browser,
          pipeline: () => this.name,
          getRun: (id) => deps.launcher.agents.getRun(id),
          // Paused or stopping means no launch soon: a Chrome waiting for one should not sit idle or outlive the daemon.
          wantsBrowser: (j) => !this.paused && !this.stopRequested && j.status === "pending" && this.stage(j)?.browser === true,
          event: (jobId, kind, data) => this.ev(jobId, kind, data),
          now: () => this.now(),
          track,
        })
      : null;
    this.snapshots = new BatchSnapshots({
      ledger: deps.ledger,
      ops: deps.snapshot,
      def: () => this.pipeline.def,
      runGate: deps.runGate,
      segmentEnd: (bi) => this.segmentEnd(bi),
      now: () => this.now(),
      event: (kind, data) => this.ev(null, kind, data),
      track,
    });
    this.cap = new CapacityGate({
      ledger: deps.ledger,
      agents: deps.launcher.agents,
      def: () => this.pipeline.def,
      fetcher: deps.fetchMetrics ?? fetchMetrics,
      endpoint: deps.endpoint,
      now: () => this.now(),
      event: (kind, data, jobId) => this.ev(jobId ?? null, kind, data),
      track,
    });
    this.preflights = new Preflights({
      runGate: deps.runGate,
      now: () => this.now(),
      job: (id) => this.L.job(this.name, id),
      command: (job, stage) => ({
        cmd: render(stage.preflight ?? "", this.ctx(job)),
        cwd: this.cwd(job),
        env: fleetEnv(this.name, { stage: stage.id, job: job.job_id, batch: job.batch_id !== null ? this.L.batch(job.batch_id) : null }),
      }),
      event: (id, kind, data) => this.ev(id, kind, data),
      failed: (job, _stage, reason, pauseStage) => {
        this.hold(job, "env_failed", reason);
        if (pauseStage) {
          this.setPaused(true, `env_failed:${pauseStage}`);
          this.ev(null, "env-pause", { stage: pauseStage });
        }
      },
      track,
      inFlight: (job, stage, timeoutMs) => {
        if (timeoutMs === null) this.L.deleteProbe(this.name, job.job_id);
        else this.L.addProbe(this.name, job.job_id, stage.id, this.now(), timeoutMs);
      },
      pauseAfter: () => this.pipeline.def.envFailPauseAfter ?? DEFAULT_ENV_FAIL_PAUSE,
    });
    deps.ledger.clearProbes(this.name); // Left by a daemon that died; nothing is running them now.
  }

  private get name(): string {
    return this.pipeline.def.name;
  }

  private get stages(): StageDef[] {
    return this.pipeline.def.stages;
  }

  private get L(): FleetLedger {
    return this.deps.ledger;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private stage(job: JobRow): StageDef | undefined {
    return this.stages[job.stage_index];
  }

  private jobDef(job: JobRow): JobDef {
    return JSON.parse(job.vars_json) as JobDef;
  }

  private cwd(job: JobRow): string {
    return this.jobDef(job).cwd ?? this.pipeline.def.cwd;
  }

  private ev(jobId: string | null, kind: string, data: unknown): void {
    this.L.event(this.name, jobId, kind, data, this.now());
  }

  seed(): number {
    return this.L.seedJobs(this.name, this.pipeline.def.jobs, this.now());
  }

  /** True when every job is done or failed (held jobs keep the fleet alive). */
  finished(): boolean {
    const jobs = this.L.jobs(this.name);
    return (
      jobs.length > 0 &&
      jobs.every((j) => j.status === "done" || j.status === "failed") &&
      [...this.gates.keys()].every((k) => k === CAPACITY_POLL_KEY) &&
      this.backupsPending === 0
    );
  }

  async tick(): Promise<void> {
    await this.consumeActions();
    if (this.exitNow) return;
    for (const job of this.L.jobs(this.name, "running")) this.harvest(job);
    this.harvestBatch();
    this.checkProvider();
    this.planBatch();
    this.snapshots.reconcile();
    this.browsers?.sweep();
    this.cap.tick(this.endpointWorkers());
    if (!this.paused && !this.stopRequested) this.dispatch();
  }

  /** Effective seats, the last metrics and endpoint usage (`fleet status`). */
  capacityStatus() {
    return this.cap.status();
  }

  /** Wait for in-flight gates and backups (tests / graceful shutdown). Work started by the ones finishing is waited for too. */
  async drain(): Promise<void> {
    await this.settleGates();
    // No tick comes after this: last chance for what a gate just ended, or a Chrome that just came up.
    this.browsers?.sweep();
    this.snapshots.reconcile();
    await this.settleGates();
    await this.backupChain;
  }

  private async settleGates(): Promise<void> {
    while (this.gates.size > 0) await Promise.all([...this.gates.values()]);
  }

  // ------------------------------------------------------------ stage shape

  private isBatchStage(i: number): boolean {
    return Boolean(this.stages[i]?.batch);
  }

  /** Last index of the reports/QA segment that follows batch stage `bi` (bi when empty). */
  private segmentEnd(bi: number): number {
    let j = bi + 1;
    while (j < this.stages.length && !this.isBatchStage(j) && stageWrites(this.stages[j] as StageDef) === "reports") j++;
    return j - 1;
  }

  /** The batch stage whose segment contains stage index `i`, or -1. */
  private segmentOwner(i: number): number {
    for (let bi = i - 1; bi >= 0; bi--) {
      if (this.isBatchStage(bi)) return i <= this.segmentEnd(bi) ? bi : -1;
      if (stageWrites(this.stages[bi] as StageDef) !== "reports") return -1;
    }
    return -1;
  }

  // ---------------------------------------------------------------- actions

  private async consumeActions(): Promise<void> {
    for (const a of this.L.pendingActions(this.name)) {
      const result = await this.apply(a);
      this.L.consumeAction(a.id, result, this.now());
      this.ev(a.job_id, "action", { op: a.op, note: a.note, result });
    }
  }

  private async apply(a: ActionRow): Promise<string> {
    const L = this.L;
    if (a.op === "pause") return this.setPaused(true, a.note ?? "paused by root");
    if (a.op === "unpause") {
      this.preflights.resetStreaks();
      return this.setPaused(false, null);
    }
    if (a.op === "stop" || a.op === "stop-now") {
      // A stop nobody consumed must not kill the next daemon (the HTTP / MCP route can queue one with no daemon up).
      if (a.created_at < this.startedAt) return "ignored: queued before this daemon started";
      this.stopRequested = true;
      // A plain stop later in the same tick must not undo --now.
      this.exitNow ||= a.op === "stop-now";
      return this.exitNow ? "exiting now (workers keep running; the next fleet up adopts them)" : "stopping (running workers finish; nothing new is dispatched)";
    }
    if (a.op === "stop-cancel") {
      if (a.created_at < this.startedAt) return "ignored: queued before this daemon started";
      this.stopRequested = true;
      const failed = this.cancelAllRuns(a.note ?? "fleet stop --cancel");
      return failed.length ? `stopping; could not cancel ${failed.join(", ")}` : "stopping; workers cancelled, their jobs hold as cancelled";
    }
    if (a.op === "cancel-batch" || a.op === "reject-batch") return this.cancelBatch(a.op === "reject-batch", a.note);
    if (a.op === "reload") {
      if (!this.deps.reload) return "reload unsupported";
      try {
        this.pipeline = await this.deps.reload();
        const added = this.seed();
        return `reloaded rev ${this.pipeline.rev}, ${added} new job(s)`;
      } catch (e) {
        return `reload failed: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    const job = a.job_id ? L.job(this.name, a.job_id) : null;
    if (!job) return `no such job: ${a.job_id}`;
    if (a.expected_rev !== null && a.expected_rev !== undefined && a.expected_rev !== job.rev) {
      return `conflict: job rev is ${job.rev}, action expected ${a.expected_rev}`;
    }
    switch (a.op) {
      case "resume":
      case "retry": {
        if (a.op === "resume" && job.status !== "held") return `job is ${job.status}, not held`;
        if (job.status === "running" || job.status === "done" || job.status === "batched") return `job is ${job.status}`;
        // A hold takes a job out of its batch (it may not be back before the batch closes), so its QA segment needs a new
        // build first. An env_failed hold on a snapshot stays a member: no worker ran, and that build is still there.
        const member = job.batch_id !== null ? L.batch(job.batch_id) : null;
        const owner = member && this.buildAlive(member) ? -1 : this.segmentOwner(job.stage_index);
        if (a.op === "resume" && owner < 0 && this.reopenDeleteHold(job)) return "resumed: deletions kept, continuing with this run's result";
        const rebatch = owner >= 0 ? { stage_index: owner, ready_at: this.now(), batch_id: null } : {};
        L.updateJob(this.name, job.job_id, {
          ...CLEAR_HOLD,
          ...rebatch,
          status: "pending",
          ...(this.isBatchStage(job.stage_index) ? { ready_at: this.now() } : {}),
          ...(a.op === "retry" ? { fresh_next: 1 } : {}),
          next_note: a.note ?? null,
        });
        const how = a.op === "retry" ? "retrying with a fresh worker" : "resumed";
        return owner >= 0 ? `${how}; re-entering batch stage ${this.stages[owner]?.id}` : how;
      }
      case "skip":
      case "accept": {
        if (job.status === "running" || job.status === "batched") return `job is ${job.status}; wait or let it hold first`;
        const done = `${a.op}ed stage ${this.stage(job)?.id ?? "?"}`;
        if (a.op === "accept") this.deps.verdicts?.rootDecided(this.name, job, "accept");
        const owner = this.segmentOwner(job.stage_index);
        if (owner >= 0 && job.stage_index < this.segmentEnd(owner)) {
          // The next stage still checks this build, and the hold took the job out of its batch.
          const b = job.batch_id !== null ? L.batch(job.batch_id) : this.lastBatchOf(job, owner);
          if (!b || !this.buildAlive(b)) {
            L.updateJob(this.name, job.job_id, { ...CLEAR_HOLD, status: "pending", stage_index: owner, ready_at: this.now(), batch_id: null, next_note: null, last_summary: a.note ?? `${a.op}ed by root` });
            return `${done}; its build is gone, re-entering batch stage ${this.stages[owner]?.id} (its segment runs again on the new build)`;
          }
          this.advance({ ...job, batch_id: b.id }, a.note ?? `${a.op}ed by root`);
          return done;
        }
        this.advance(job, a.note ?? `${a.op}ed by root`);
        return done;
      }
      case "reject":
        if (job.status === "batched") return "job is in a building batch";
        if (job.reject_note !== null) return "already being rejected; waiting for its worker to go";
        if (job.status === "running") return this.beginReject(job, a.note ?? "rejected by root");
        this.deps.verdicts?.rootDecided(this.name, job, "reject");
        L.updateJob(this.name, job.job_id, { ...CLEAR_HOLD, status: "failed", batch_id: null, hold_reason: a.note ?? "rejected by root" });
        return "rejected";
      default:
        return `unknown op ${a.op}`;
    }
  }

  /** Every live worker, jobs' and the integrator's. A job's worker may be gone already; harvest deals with that. */
  private cancelAllRuns(note: string): string[] {
    const failed: string[] = [];
    const active = this.L.activeBatch(this.name);
    const ids = [
      ...this.L.jobs(this.name, "running").map((j) => this.L.latestStageRun(this.name, j.job_id)?.run_id),
      ...(active?.status === "building" ? [active.run_id] : []),
    ];
    for (const id of new Set(ids)) {
      const run = id ? this.deps.launcher.agents.getRun(id) : null;
      if (!run || TERMINAL.has(run.status)) continue;
      try {
        this.deps.launcher.cancel(run.id);
        this.ev(null, "run-cancelled", { run: run.id, note });
      } catch {
        failed.push(run.id);
      }
    }
    return failed;
  }

  /**
   * Stop the batch being built, in one step: its integrator is cancelled and every member held (or, with reject,
   * failed). No new batch opens until that integrator is really gone, since it may still be writing shared files.
   */
  private cancelBatch(reject: boolean, note: string | null): string {
    const b = this.L.activeBatch(this.name);
    if (!b || (b.status !== "draining" && b.status !== "building")) return "no batch is being built";
    const reason = note ?? `batch ${b.id} cancelled by root`;
    const run = b.run_id ? this.deps.launcher.agents.getRun(b.run_id) : null;
    if (run && !TERMINAL.has(run.status)) {
      try {
        this.deps.launcher.cancel(run.id);
      } catch (e) {
        return `not cancelled: cannot stop integrator ${run.id} (${e instanceof Error ? e.message : String(e)})`;
      }
      this.cancellingIntegrator = run.id;
    }
    // A `run` command cannot be stopped from here; it finishes, and no new batch opens over it.
    const command = `batch:${b.id}`;
    if (!b.run_id && this.gates.has(command)) this.cancellingCommand = command;
    const members = this.batchJobs(b).filter((j) => j.batch_id === b.id && (j.status === "batched" || j.status === "pending"));
    this.failBatch(b, "cancelled", reason);
    if (reject) {
      for (const j of members) {
        this.L.updateJob(this.name, j.job_id, { ...CLEAR_HOLD, status: "failed", batch_id: null, hold_reason: reason });
        this.ev(j.job_id, "job-rejected", { stage: b.stage, batch: b.id, note: reason });
      }
    }
    return `batch ${b.id} cancelled; ${members.length} job(s) ${reject ? "rejected" : "held"}${this.cancellingIntegrator ? `; waiting for integrator ${this.cancellingIntegrator} to exit` : ""}${this.cancellingCommand ? "; its command is left to finish" : ""}`;
  }

  /**
   * Reject on a running job: its worker may still be writing, so stop it first. The job stays `running` meanwhile,
   * which keeps its seat, keeps a batch's drain waiting and keeps `fleet stop` waiting; harvest finishes the reject.
   */
  private beginReject(job: JobRow, note: string): string {
    const sr = this.L.latestStageRun(this.name, job.job_id);
    const run = sr ? this.deps.launcher.agents.getRun(sr.run_id) : null;
    const live = run && !TERMINAL.has(run.status) ? run : null;
    if (live) {
      try {
        this.deps.launcher.cancel(live.id);
      } catch (e) {
        return `not rejected: cannot cancel run ${live.id} (${e instanceof Error ? e.message : String(e)}); the job keeps running`;
      }
    }
    this.L.updateJob(this.name, job.job_id, { reject_note: note });
    if (live) return `cancelling run ${live.id}; the job fails once its worker is gone`;
    return this.gates.has(job.job_id) ? "rejecting; the job fails once its gate is done" : "rejected";
  }

  /** The worker of a job being rejected is gone: close its stage run and fail the job. */
  private finishReject(job: JobRow, sr: StageRunRow | null): void {
    const note = job.reject_note ?? "rejected by root";
    if (sr?.status === "dispatched") {
      this.L.finishStageRun(sr.id, { status: "cancelled", summary: note }, this.now());
      const over = checkDeletes(sr.delete_base_json, this.cwd(job), this.pipeline.def.maxDeletes);
      if (over) this.ev(job.job_id, "delete-guard", { stage: sr.stage, count: over.files.length, max: over.max, rejected: true });
    }
    this.deps.verdicts?.rootDecided(this.name, job, "reject");
    this.L.updateJob(this.name, job.job_id, { ...CLEAR_HOLD, status: "failed", batch_id: null, hold_reason: note, reject_note: null });
    this.ev(job.job_id, "job-rejected", { stage: sr?.stage, run: sr?.run_id, note });
  }

  /** A previous daemon's pause that only root may lift. */
  restorePause(reason: string): void {
    this.setPaused(true, reason);
    this.ev(null, "pause-restored", { reason });
  }

  private setPaused(on: boolean, reason: string | null): string {
    this.paused = on;
    this.pauseReason = reason;
    return on ? `paused: ${reason}` : "unpaused";
  }

  // ---------------------------------------------------------------- harvest

  /**
   * A worker that is gone, or stuck in a tool past any tool's own limit. Only tool stalls count: a run with no active
   * tool may just be queued at the model server, and the run budget covers that.
   */
  private settleDeadRun(run: RunRow, jobId: string | null = null): RunRow {
    const d = deriveStatus(run, this.now());
    if (d.orphaned) return this.deps.launcher.reap(run);
    if (!run.active_tool || !d.flags.includes("stalled")) return run;
    const error = `stalled: tool ${run.active_tool} made no progress for ${Math.round(d.idleMs / 60_000)} min; worker killed`;
    this.ev(jobId, "run-stalled", { run: run.id, tool: run.active_tool, idleMs: d.idleMs });
    return this.deps.launcher.killStalled(run, error);
  }

  private harvest(job: JobRow): void {
    const key = job.job_id;
    if (this.gates.has(key)) return;
    const sr = this.L.latestStageRun(this.name, job.job_id);
    if (job.reject_note === null && (!sr || sr.status !== "dispatched")) {
      this.hold(job, "uncertain", "running job has no dispatched stage run");
      return;
    }
    let run = sr ? this.deps.launcher.agents.getRun(sr.run_id) : null;
    if (run && !TERMINAL.has(run.status)) run = this.settleDeadRun(run, job.job_id);
    if (run && !TERMINAL.has(run.status)) return;
    if (job.reject_note !== null) {
      this.finishReject(job, sr);
      return;
    }
    if (!sr || !run) {
      this.hold(job, "uncertain", `agent run ${sr?.run_id} missing`);
      return;
    }
    const stage = this.stage(job);
    if (!stage) {
      this.hold(job, "uncertain", `stage index ${job.stage_index} out of range`);
      return;
    }
    if (this.deleteGuardTrips(job, stage, sr.id, sr.started_at, sr.delete_base_json)) return;

    if (run.status === "cancelled") {
      this.L.finishStageRun(sr.id, { status: "cancelled" }, this.now());
      this.hold(job, "cancelled", "worker run was cancelled");
      return;
    }
    if (run.status === "failed") {
      this.L.finishStageRun(sr.id, { status: "failed", summary: run.error }, this.now());
      if (STUCK_ERROR.test(run.error ?? "")) {
        this.stuck(job, stage, sr.id, run.error ?? "");
        return;
      }
      if (PROVIDER_ERROR.test(run.error ?? "")) {
        this.outage(job, stage, run.error ?? "");
        return;
      }
      if (CONTEXT_OVERFLOW.test(run.error ?? "") && this.lastDispatchCarried(job)) {
        // A carried thread outgrew the window: not the stage's fault — start it fresh without spending an attempt.
        this.L.updateJob(this.name, job.job_id, { status: "pending", fresh_next: 1, next_note: CONTEXT_NOTE });
        this.ev(job.job_id, "context-overflow", { stage: stage.id, error: (run.error ?? "").slice(0, 300) });
        return;
      }
      const ctxHint = CONTEXT_OVERFLOW.test(run.error ?? "") ? ` ${CONTEXT_NOTE}` : "";
      this.retryOr(job, stage, "run_failed", `worker run failed: ${run.error ?? "unknown"}${ctxHint}`, true);
      return;
    }
    const r = parseResult(run);
    if (r.status === "blocked") {
      this.L.finishStageRun(sr.id, { status: "blocked", summary: r.summary }, this.now());
      this.hold(job, "blocked", [r.summary, r.details].filter(Boolean).join("\n\n"));
      return;
    }
    if (stage.review) {
      this.reviewed(job, stage, sr.id, run, r);
      return;
    }
    if (r.status === "failed") {
      if (stageRole(stage) === "qa") {
        this.L.finishStageRun(sr.id, { status: "product_fail", summary: r.summary }, this.now());
        this.qaFailed(job, stage, r);
        return;
      }
      this.L.finishStageRun(sr.id, { status: "failed", summary: r.summary }, this.now());
      this.retryOr(job, stage, "worker_failed", `worker gave up: ${r.summary}`, true);
      return;
    }
    if (!r.submitted) this.ev(job.job_id, "no-submit", { stage: stage.id });
    this.verify(job, stage, sr.id, run, r);
  }

  /** Too many new deletions in the job's cwd: hold before any outcome of the run is acted on (S-2). */
  private deleteGuardTrips(job: JobRow, stage: StageDef, srId: number, startedAt: number, baseJson: string | null): boolean {
    const v = checkDeletes(baseJson, this.cwd(job), this.pipeline.def.maxDeletes);
    if (!v) return false;
    const others = this.sharedWorktree(this.cwd(job), startedAt, job.job_id, null);
    this.L.finishStageRun(srId, { status: "blocked", summary: `${v.files.length} file(s) deleted` }, this.now());
    this.ev(job.job_id, "delete-guard", { stage: stage.id, count: v.files.length, max: v.max, concurrent: others });
    this.deps.verdicts?.deleteBlocked(this.name, job, srId);
    this.hold(job, "uncertain", deleteHoldReason(v, this.cwd(job), others, this.pipeline.def.backupRef));
    return true;
  }

  /** Every other run in this worktree during [from, now], job stages and integrators alike: any of them may have done it. */
  private sharedWorktree(cwd: string, from: number, exceptJob: string | null, exceptBatch: number | null): string[] {
    const now = this.now();
    const stageRuns = this.L.overlappingStageRuns(this.name, exceptJob ?? "", from, now)
      .filter((r) => this.sameCwd(r.job_id, cwd))
      .map((r) => `${r.job_id}/${r.stage}`);
    if (cwd !== this.pipeline.def.cwd) return stageRuns; // Integrators work in the pipeline cwd.
    return [...stageRuns, ...this.L.overlappingIntegrators(this.name, exceptBatch, from, now).map((b) => `batch-${b.id}/${b.stage} (run ${b.run_id})`)];
  }

  private sameCwd(jobId: string, cwd: string): boolean {
    const j = this.L.job(this.name, jobId);
    return Boolean(j && this.cwd(j) === cwd);
  }

  /** Root read the list and keeps going: the same finished run goes on to its gate, unguarded this time. */
  private reopenDeleteHold(job: JobRow): boolean {
    const sr = this.L.latestStageRun(this.name, job.job_id);
    // A batch hold has no run of its own to reopen: those jobs rebuild.
    if (job.hold_kind !== "uncertain" || !isDeleteHold(job.hold_reason) || sr?.status !== "blocked" || this.isBatchStage(job.stage_index)) return false;
    this.L.addStageRun({ pipeline: this.name, job_id: job.job_id, stage: sr.stage, attempt: job.attempts + 1, run_id: sr.run_id, status: "dispatched", started_at: this.now() });
    this.L.updateJob(this.name, job.job_id, { status: "running", hold_kind: null, hold_reason: null, held_at: null });
    return true;
  }

  /** Gate + (for QA inside a batch) build-fingerprint check, then advance or retry. */
  private verify(job: JobRow, stage: StageDef, srId: number, run: RunRow, r: Result): void {
    const member = job.batch_id !== null ? this.L.batch(job.batch_id) : null;
    const batch = stageRole(stage) === "qa" ? member : null;
    const fpCmd = batch?.fingerprint ? this.stages[batch.stage_index]?.fingerprint : undefined;
    const snapshot = batch?.snapshot_dir ?? null;
    if (!stage.gate && !fpCmd) {
      this.L.finishStageRun(srId, { status: "passed", summary: r.summary }, this.now());
      this.deps.verdicts?.unverified(this.name, job, srId, run.outcome);
      this.advance(job, r.summary);
      return;
    }
    const ctx = this.ctx(job);
    const env = fleetEnv(this.name, { stage: stage.id, job: job.job_id, run: run.id, batch: member });
    const timeout = gateTimeout(stage, this.deps.gateTimeoutMs);
    const cmd = stage.gate ? render(stage.gate, ctx) : "";
    const p = (async () => {
      const g = stage.gate ? await this.deps.runGate(cmd, this.cwd(job), env, timeout) : null;
      const fresh = this.stillVerifying(job.job_id);
      if (!fresh) return;
      if (g) this.ev(job.job_id, g.ok ? "gate-pass" : "gate-fail", { stage: stage.id, code: g.code, timedOut: g.timedOut });
      if (g && !g.ok) {
        this.L.finishStageRun(srId, { status: "gate_failed", summary: r.summary, gate_output: g.output }, this.now());
        this.deps.verdicts?.gateFailed(this.name, fresh, srId, g.code);
        const note = `The stage gate failed${g.timedOut ? " (timed out)" : ""}:\n$ ${cmd}\n${g.output || "(no output)"}\n\nFix the problem, then call submit_result again.`;
        this.retryOr(fresh, stage, "gate_failed", note, false);
        return;
      }
      if (fpCmd && batch) {
        const fp = await this.deps.runGate(render(fpCmd, ctx), snapshot ?? this.pipeline.def.cwd, fingerprintEnv(this.name, batch), timeout);
        if (!this.stillVerifying(job.job_id)) return;
        const now = fp.output.trim();
        if (!fp.ok || now !== batch.fingerprint) {
          this.L.finishStageRun(srId, { status: "failed", summary: r.summary, gate_output: g?.output ?? null }, this.now());
          this.deps.verdicts?.envFailed(this.name, fresh, srId);
          this.hold(
            fresh,
            "uncertain",
            `build fingerprint changed during QA: batch ${batch.id} built ${batch.fingerprint}, now ${fp.ok ? now : `(fingerprint command failed: ${fp.output})`}. ` +
              "Resume to rebuild in a new batch.",
          );
          return;
        }
      }
      this.L.finishStageRun(srId, { status: "passed", summary: r.summary, gate_output: g?.output ?? null }, this.now());
      this.deps.verdicts?.passed(this.name, fresh, srId, g?.code ?? undefined);
      this.advance(fresh, r.summary);
    })()
      .catch((e) => {
        const fresh = this.stillVerifying(job.job_id);
        if (fresh) this.deps.verdicts?.envFailed(this.name, fresh, srId);
        if (fresh) this.hold(fresh, "uncertain", `gate crashed: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => this.gates.delete(job.job_id));
    this.gates.set(job.job_id, p);
  }

  /** The job's row while its gate's verdict still applies; null once root moved it on. Harvest finishes a reject. */
  private stillVerifying(jobId: string): JobRow | null {
    const j = this.L.job(this.name, jobId);
    return j?.status === "running" && j.reject_note === null ? j : null;
  }

  /** Provider outage: not the worker's fault — re-dispatch after a cooldown without spending an attempt. */
  private outage(job: JobRow, stage: StageDef, error: string): void {
    this.noteProviderFail();
    if (job.outages >= MAX_OUTAGES) {
      this.hold(job, "run_failed", `${job.outages} provider outages on stage ${stage.id}; last: ${error}`);
      return;
    }
    this.L.updateJob(this.name, job.job_id, {
      status: "pending",
      outages: job.outages + 1,
      not_before: this.now() + (this.deps.outageCooldownMs ?? 60_000),
      next_note: OUTAGE_NOTE,
      fresh_next: 0,
    });
    this.ev(job.job_id, "provider-interrupted", { stage: stage.id, error: error.slice(0, 300), outages: job.outages + 1 });
  }

  /** Stuck worker: one fresh retry told what it got stuck on (spends an attempt); stuck again → hold. */
  private stuck(job: JobRow, stage: StageDef, srId: number, error: string): void {
    const repeat = isRepeatStuck(this.L.stageRuns(this.name, job.job_id), srId, stage.id);
    this.ev(job.job_id, "stuck", { stage: stage.id, repeat, error: error.slice(0, 500) });
    this.deps.verdicts?.stuck(this.name, job, srId);
    if (repeat) this.hold(job, "stuck", error);
    else this.retryOr(job, stage, "stuck", stuckNote(error), true);
  }

  private noteProviderFail(): void {
    const now = this.now();
    this.providerFails.push(now);
    this.lastProviderFail = now;
  }

  private retryOr(job: JobRow, stage: StageDef, kind: HoldKind, note: string, fresh: boolean): void {
    const limit = stage.retries ?? 2;
    if (job.attempts < limit) {
      this.L.updateJob(this.name, job.job_id, {
        status: "pending",
        attempts: job.attempts + 1,
        next_note: note,
        fresh_next: fresh ? 1 : 0,
      });
      this.ev(job.job_id, "retry", { stage: stage.id, kind, attempt: job.attempts + 1, of: limit });
      return;
    }
    this.hold(job, kind, note);
  }

  private qaFailed(job: JobRow, stage: StageDef, r: Result): void {
    this.deps.verdicts?.implRejected(this.name, job);
    const report = [r.summary, r.details].filter(Boolean).join("\n\n");
    const target = stage.repair ? this.stages.findIndex((s) => s.id === stage.repair) : -1;
    if (target >= 0 && job.repairs < (stage.repairRounds ?? 1)) {
      this.sendToRepair(job, stage, target, `Independent QA (${stage.id}) reported failures:\n${report}\n\nFix them, then call submit_result again.`, job.repairs + 1, job.repairs + 1);
      return;
    }
    this.hold(job, "product_fail", report);
  }

  /** Back to the impl worker's own thread; it re-enters the next batch, gets rebuilt and re-checked. */
  private sendToRepair(job: JobRow, stage: StageDef, target: number, note: string, repairs: number, round: number): void {
    this.L.updateJob(this.name, job.job_id, {
      status: "pending",
      stage_index: target,
      attempts: 0,
      repairs,
      fresh_next: 0,
      batch_id: null,
      ...(this.isBatchStage(target) ? { ready_at: this.now() } : {}),
      next_note: note,
    });
    this.ev(job.job_id, "repair", { from: stage.id, to: stage.repair, round });
  }

  /** A review stage's outcome. Its repairs have their own count: a review must not use up a QA stage's. */
  private reviewed(job: JobRow, stage: StageDef, srId: number, run: RunRow, r: Result): void {
    const findings = parseFindings(r.findings);
    if (r.status === "failed" || !findings) {
      const why = r.status === "failed" ? `reviewer gave up: ${r.summary}` : "review ended without a valid findings list";
      this.L.finishStageRun(srId, { status: "failed", summary: why }, this.now());
      this.retryOr(job, stage, "worker_failed", why, true);
      return;
    }
    const prior = this.L.stageRuns(this.name, job.job_id).filter((x) => x.stage === stage.id && x.status === "product_fail").length;
    const blocking = blockingFindings(findings, stage.review?.repairOn);
    const counts = severityCounts(findings);
    this.ev(job.job_id, "review-findings", { stage: stage.id, round: prior + 1, run: run.id, reviewed: job.writer_run_id ?? job.impl_run_id, ...counts, blocking: blocking.length });
    if (blocking.length === 0) {
      this.deps.verdicts?.implReviewed(this.name, job, counts, false);
      this.verify(job, stage, srId, run, r);
      return;
    }
    this.L.finishStageRun(srId, { status: "product_fail", summary: `${blocking.length} blocking finding(s): ${counts.wrong} wrong, ${counts.misleading} misleading, ${counts.minor} minor` }, this.now());
    this.deps.verdicts?.implReviewed(this.name, job, counts, true);
    const sheet = repairSheet(stage.id, blocking);
    const target = stage.repair ? this.stages.findIndex((s) => s.id === stage.repair) : -1;
    if (target >= 0 && prior < (stage.repairRounds ?? DEFAULT_REVIEW_REPAIRS)) {
      this.sendToRepair(job, stage, target, sheet, job.repairs, prior + 1);
      return;
    }
    this.hold(job, "product_fail", sheet);
  }

  private advance(job: JobRow, summary: string | null): void {
    const next = job.stage_index + 1;
    const done = next >= this.stages.length;
    let batchId: number | null = null;
    if (!done && job.batch_id !== null) {
      const b = this.L.batch(job.batch_id);
      if (b && next <= this.segmentEnd(b.stage_index)) batchId = job.batch_id;
    }
    this.L.updateJob(this.name, job.job_id, {
      status: done ? "done" : "pending",
      stage_index: done ? job.stage_index : next,
      attempts: 0,
      outages: 0,
      next_note: null,
      fresh_next: 0,
      hold_kind: null,
      hold_reason: null,
      held_at: null,
      not_before: null,
      last_summary: summary,
      batch_id: batchId,
      ...(!done && this.isBatchStage(next) ? { ready_at: this.now() } : {}),
    });
    this.ev(job.job_id, done ? "job-done" : "advance", { to: done ? null : this.stages[next]?.id });
    if (done && !this.stages.some((s) => s.batch)) this.queueBackup(`fleet ${this.name}: ${job.job_id} done`);
  }

  private hold(job: JobRow, kind: HoldKind, reason: string): void {
    // Whatever led here, a held job has no worker: a row left open would count as seat time forever.
    const open = this.L.latestStageRun(this.name, job.job_id);
    if (open?.status === "dispatched") this.L.finishStageRun(open.id, { status: kind === "cancelled" ? "cancelled" : "failed", summary: reason.slice(0, 500) }, this.now());
    this.L.updateJob(this.name, job.job_id, {
      status: "held",
      hold_kind: kind,
      hold_reason: reason.slice(0, 8000),
      held_at: this.now(),
      batch_id: kind === "env_failed" && this.onLiveSnapshot(job) ? job.batch_id : null,
    });
    this.ev(job.job_id, "hold", { kind, stage: this.stage(job)?.id, reason: reason.slice(0, 500) });
    this.deps.notify?.(job, kind, reason);
  }

  // ---------------------------------------------------------------- batches

  /** Can a member still run on this batch's build? */
  private buildAlive(b: BatchRow): boolean {
    return b.status === "qa" && (!b.snapshot_dir || this.snapshots.alive(b));
  }

  /** On a snapshot a held member can stay: unlike an in-place build, it keeps nobody frozen. */
  private onLiveSnapshot(job: JobRow): boolean {
    const b = job.batch_id !== null ? this.L.batch(job.batch_id) : null;
    return Boolean(b?.snapshot_dir && this.buildAlive(b));
  }

  private lastBatchOf(job: JobRow, stageIndex: number): BatchRow | null {
    return (
      this.L.batches(this.name)
        .reverse()
        .find((b) => b.stage_index === stageIndex && (JSON.parse(b.job_ids_json) as string[]).includes(job.job_id)) ?? null
    );
  }

  private batchJobs(b: BatchRow): JobRow[] {
    const ids = JSON.parse(b.job_ids_json) as string[];
    return ids.map((id) => this.L.job(this.name, id)).filter((j): j is JobRow => j !== null);
  }

  private batchCtx(b: BatchRow, stage: StageDef): TemplateCtx {
    return {
      pipeline: this.name,
      job: { id: `batch-${b.id}` },
      stage: stage.id,
      prevSummary: "",
      batch: { id: b.id, jobs: this.batchJobs(b).map((j) => this.jobDef(j)), fingerprint: b.fingerprint, snapshot: b.snapshot_dir },
    };
  }

  /** Open a batch when due; launch its integrator once build-input writers have drained; close it when QA is over. */
  private planBatch(): void {
    const L = this.L;
    for (const q of L.snapshotQaBatches(this.name)) this.maybeClose(q);
    if (this.cancellingIntegrator) {
      const run = this.deps.launcher.agents.getRun(this.cancellingIntegrator);
      if (run && !TERMINAL.has(run.status) && !deriveStatus(run, this.now()).orphaned) return;
      this.cancellingIntegrator = null;
    }
    if (this.cancellingCommand) {
      if (this.gates.has(this.cancellingCommand)) return;
      this.cancellingCommand = null;
    }
    const active = L.activeBatch(this.name);
    if (active) {
      if (active.status === "qa") this.maybeClose(active);
      else if (active.status === "draining" && !this.paused && !this.stopRequested) this.maybeLaunchBatch(active);
      return;
    }
    if (this.paused || this.stopRequested) return;
    const now = this.now();
    const jobs = L.jobs(this.name);
    for (let bi = 0; bi < this.stages.length; bi++) {
      const stage = this.stages[bi] as StageDef;
      if (!stage.batch) continue;
      const ready = jobs
        .filter((j) => j.status === "pending" && j.stage_index === bi)
        .sort((a, b) => (a.ready_at ?? 0) - (b.ready_at ?? 0) || a.ord - b.ord);
      if (ready.length === 0) continue;
      const { min, max, maxWaitMs } = batchCfg(stage);
      const waited = now - (ready[0]?.ready_at ?? now);
      // Jobs that can still arrive at this batch stage (held ones don't count — they would block forever).
      const upstream = jobs.filter((j) => j.stage_index < bi && ["pending", "running", "parked"].includes(j.status)).length;
      const due =
        ready.length >= min ||
        upstream === 0 ||
        (waited >= maxWaitMs && ready.length >= 2) ||
        waited >= 3 * maxWaitMs;
      if (!due) continue;
      const members = ready.slice(0, max);
      const id = L.addBatch({
        pipeline: this.name,
        stage: stage.id,
        stage_index: bi,
        job_ids_json: JSON.stringify(members.map((j) => j.job_id)),
        status: "draining",
        opened_at: now,
        scoped: stage.batch.ownedPaths ? 1 : 0,
      });
      for (const j of members) L.updateJob(this.name, j.job_id, { status: "batched", batch_id: id });
      this.ev(null, "batch-open", { batch: id, stage: stage.id, jobs: members.map((j) => j.job_id), waitedMs: waited, upstream });
      const b = L.batch(id);
      if (b) this.maybeLaunchBatch(b);
      return;
    }
  }

  /** Real workers: what the endpoint carries, and what an integrator has to wait for. */
  private workersUsed(): number {
    const b = this.L.activeBatch(this.name);
    return this.L.jobs(this.name, "running").length + (b?.status === "building" && b.run_id ? 1 : 0);
  }

  /** Workers on the pipeline's own server: what the endpoint cap counts. */
  private endpointWorkers(): number {
    const def = this.pipeline.def;
    const off = this.L.jobs(this.name, "running").filter((j) => offEndpoint(this.stage(j), def)).length;
    return this.workersUsed() - off;
  }

  /** Workers plus probes: a probe holds its job's future seat, so dispatch does not hand that seat to another job. */
  private seatsUsed(): number {
    return this.workersUsed() + this.preflights.inFlight;
  }

  private maybeLaunchBatch(b: BatchRow): void {
    const L = this.L;
    if (b.not_before && this.now() < b.not_before) return;
    // Drain: running build-input writers finish first (nothing new starts — the freeze is already on).
    // A scoped batch has no freeze: its snapshot leaves their paths out instead.
    if (!b.scoped) {
      const writers = L.jobs(this.name, "running").filter((j) => {
        const s = this.stage(j);
        return s && stageWrites(s) !== "reports";
      });
      if (writers.length > 0) return;
    }
    const stage = this.stages[b.stage_index];
    if (!stage?.run && this.workersUsed() >= this.cap.seats()) return;
    if (!stage) {
      this.failBatch(b, "uncertain", `batch stage index ${b.stage_index} out of range`);
      return;
    }
    let ids = JSON.parse(b.job_ids_json) as string[];
    if (!b.run_id) {
      // Late joiners that reached the stage while draining.
      const { max } = batchCfg(stage);
      const late = L.jobs(this.name, "pending")
        .filter((j) => j.stage_index === b.stage_index && j.batch_id === null)
        .sort((x, y) => (x.ready_at ?? 0) - (y.ready_at ?? 0))
        .slice(0, Math.max(0, max - ids.length));
      for (const j of late) L.updateJob(this.name, j.job_id, { status: "batched", batch_id: b.id });
      if (late.length) {
        ids = [...ids, ...late.map((j) => j.job_id)];
        L.updateBatch(b.id, { job_ids_json: JSON.stringify(ids) });
        this.ev(null, "batch-join", { batch: b.id, jobs: late.map((j) => j.job_id) });
      }
    }
    const fresh = L.batch(b.id) as BatchRow;
    if (stage.run) {
      L.updateBatch(b.id, { status: "building", run_id: null, note: null, not_before: null, fresh_next: 0, delete_base_json: deleteBaseline(this.pipeline.def.cwd, this.pipeline.def.maxDeletes), build_started_at: this.now(), step: "run", step_at: this.now() });
      this.ev(null, "batch-build", { batch: b.id, command: true, jobs: ids, attempt: fresh.attempts });
      return;
    }
    const ctx = this.batchCtx(fresh, stage);
    const prompt =
      render(stage.prompt, ctx) +
      `\n\nYou are the integrator for batch ${b.id} (${ids.length} job(s): ${ids.join(" ")}). ` +
      "Do the shared integration steps ONCE for the whole batch, then call submit_result.";
    const prev = fresh.run_id ? this.deps.launcher.agents.getRun(fresh.run_id) : null;
    const carryable = prev && TERMINAL.has(prev.status) && !fresh.fresh_next && samePolicy(runPolicy(prev), stagePolicy(this.pipeline.def.policy, stage)) && sameContext(prev, this.runContext(stage, null)) ? prev : null;
    const verdict = this.cap.admitIntegrator(carryable, prompt, this.endpointWorkers());
    if (verdict === "defer") return;
    if (carryable && verdict === "fresh") this.ev(null, "carry-budget", { batch: b.id, stage: stage.id, reason: "kvBudgetTokens", budget: this.pipeline.def.kvBudgetTokens });
    const note = fresh.note;
    const deleteBase = deleteBaseline(this.pipeline.def.cwd, this.pipeline.def.maxDeletes);
    let runId: string;
    try {
      if (carryable && verdict === "carry") {
        this.deps.launcher.continueRun(carryable.id, note ?? `Continue batch ${b.id}.`);
        runId = carryable.id;
      } else {
        runId = this.deps.launcher.newRun({
          cwd: this.pipeline.def.cwd,
          prompt: note ? `${prompt}\n\n---\nNote from the previous attempt:\n${note}` : prompt,
          name: `${this.name}:batch-${b.id}:${stage.id}`,
          ...this.runOpts(stage),
        });
      }
    } catch (e) {
      this.failBatch(fresh, "uncertain", `integrator dispatch failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    L.updateBatch(b.id, { status: "building", run_id: runId, note: null, not_before: null, fresh_next: 0, delete_base_json: deleteBase, build_started_at: this.now(), step: "integrator", step_at: this.now() });
    this.ev(null, "batch-build", { batch: b.id, run: runId, jobs: ids, attempt: fresh.attempts });
  }

  private harvestBatch(): void {
    const b = this.L.activeBatch(this.name);
    if (!b || b.status !== "building") return;
    const key = `batch:${b.id}`;
    if (this.gates.has(key)) return;
    const stage = this.stages[b.stage_index];
    if (stage?.run) {
      this.gates.set(
        key,
        this.runBatchCommand(b, stage, stage.run)
          .catch((e) => this.failBatch(b, "uncertain", `batch command crashed: ${e instanceof Error ? e.message : String(e)}`))
          .finally(() => this.gates.delete(key)),
      );
      return;
    }
    let run = b.run_id ? this.deps.launcher.agents.getRun(b.run_id) : null;
    if (!stage || !run) {
      this.failBatch(b, "uncertain", `batch ${b.id}: ${stage ? `integrator run ${b.run_id} missing` : "stage gone"}`);
      return;
    }
    if (!TERMINAL.has(run.status)) run = this.settleDeadRun(run);
    if (!TERMINAL.has(run.status)) return;
    const over = checkDeletes(b.delete_base_json, this.pipeline.def.cwd, this.pipeline.def.maxDeletes);
    if (over) {
      const others = this.sharedWorktree(this.pipeline.def.cwd, b.build_started_at ?? b.opened_at, null, b.id);
      this.ev(null, "delete-guard", { batch: b.id, stage: stage.id, count: over.files.length, max: over.max, concurrent: others });
      this.failBatch(b, "uncertain", deleteHoldReason(over, this.pipeline.def.cwd, others, this.pipeline.def.backupRef));
      return;
    }
    if (run.status === "cancelled") {
      this.failBatch(b, "cancelled", "integrator run was cancelled");
      return;
    }
    if (run.status === "failed") {
      if (PROVIDER_ERROR.test(run.error ?? "")) {
        this.noteProviderFail();
        if (b.outages >= MAX_OUTAGES) {
          this.failBatch(b, "batch_failed", `${b.outages} provider outages on integrator of batch ${b.id}; last: ${run.error ?? ""}`);
          return;
        }
        this.L.updateBatch(b.id, { status: "draining", outages: b.outages + 1, note: OUTAGE_NOTE, not_before: this.now() + (this.deps.outageCooldownMs ?? 60_000) });
        this.ev(null, "provider-interrupted", { batch: b.id, error: (run.error ?? "").slice(0, 300), outages: b.outages + 1 });
        return;
      }
      this.retryBatch(b, stage, `integrator run failed: ${run.error ?? "unknown"}`, true);
      return;
    }
    const r = parseResult(run);
    if (r.status === "blocked") {
      this.failBatch(b, "blocked", `integrator blocked: ${[r.summary, r.details].filter(Boolean).join("\n\n")}`);
      return;
    }
    if (r.status === "failed") {
      this.retryBatch(b, stage, `integrator gave up: ${r.summary}`, true);
      return;
    }
    const p = this.buildBatch(b, stage, r.summary)
      .catch((e) => this.failBatch(b, "uncertain", `batch gate crashed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.gates.delete(key));
    this.gates.set(key, p);
  }

  /** `run` instead of an integrator: the command does the shared work, then the build goes on as usual. */
  private async runBatchCommand(b: BatchRow, stage: StageDef, command: string): Promise<void> {
    const cmd = render(command, this.batchCtx(b, stage));
    const g = await this.deps.runGate(cmd, this.pipeline.def.cwd, fleetEnv(this.name, { stage: stage.id, batch: b }), gateTimeout(stage, this.deps.gateTimeoutMs));
    if (this.L.batch(b.id)?.status !== "building") return;
    this.ev(null, g.ok ? "batch-run-pass" : "batch-run-fail", { batch: b.id, stage: stage.id, code: g.code, timedOut: g.timedOut });
    const over = checkDeletes(b.delete_base_json, this.pipeline.def.cwd, this.pipeline.def.maxDeletes);
    if (over) {
      const others = this.sharedWorktree(this.pipeline.def.cwd, b.build_started_at ?? b.opened_at, null, b.id);
      this.ev(null, "delete-guard", { batch: b.id, stage: stage.id, count: over.files.length, max: over.max, concurrent: others });
      this.failBatch(b, "uncertain", deleteHoldReason(over, this.pipeline.def.cwd, others, this.pipeline.def.backupRef));
      return;
    }
    if (!g.ok) {
      this.L.updateBatch(b.id, { gate_output: g.output });
      this.retryBatch(b, stage, `The batch command failed${g.timedOut ? " (timed out)" : ""}:\n$ ${cmd}\n${g.output || "(no output)"}`, false);
      return;
    }
    const last = g.output.trim().split("\n").at(-1) ?? "";
    await this.buildBatch(this.L.batch(b.id) ?? b, stage, last.slice(0, 500) || "batch command ok");
  }

  /** The integration is done: snapshot, gate, fingerprint, then the jobs go on to QA. */
  private async buildBatch(b: BatchRow, stage: StageDef, summary: string): Promise<void> {
    const timeout = gateTimeout(stage, this.deps.gateTimeoutMs);
    const step = (name: string) => this.L.updateBatch(b.id, { step: name, step_at: this.now() });
    if (stage.batch?.snapshot) step("snapshot");
    const snap = await this.snapshots.take(b, stage, b.scoped ? this.unsettledPaths(b, stage) : null);
    const cwd = snap?.cwd ?? this.pipeline.def.cwd;
    const built = this.L.batch(b.id) ?? b;
    const env = fingerprintEnv(this.name, built);
    const ctx = this.batchCtx(built, stage);
    const cmd = stage.gate ? render(stage.gate, ctx) : "";
    if (stage.gate) step("gate");
    const g = stage.gate ? await this.deps.runGate(cmd, cwd, env, timeout) : null;
    if (this.L.batch(b.id)?.status !== "building") return;
    if (g) this.ev(null, g.ok ? "gate-pass" : "gate-fail", { batch: b.id, stage: stage.id, code: g.code, timedOut: g.timedOut });
    if (g && !g.ok) {
      const where = snap ? ` It ran in a snapshot of your work tree (${snap.cwd}): fix the files in your own cwd, not there.` : "";
      const note = `The batch gate failed${g.timedOut ? " (timed out)" : ""}:\n$ ${cmd}\n${g.output || "(no output)"}\n\nFix the problem, then call submit_result again.${where}`;
      this.L.updateBatch(b.id, { gate_output: g.output });
      this.retryBatch(b, stage, note, false);
      return;
    }
    let fingerprint: string | null = null;
    if (stage.fingerprint) {
      step("fingerprint");
      const fp = await this.deps.runGate(render(stage.fingerprint, ctx), cwd, env, timeout);
      if (!fp.ok || !fp.output.trim()) {
        this.failBatch(b, "uncertain", `fingerprint command failed: ${fp.output}`);
        return;
      }
      fingerprint = fp.output.trim();
    }
    await this.snapshots.markBuilt(built);
    this.buildDone(b, summary, g?.output ?? null, fingerprint);
  }

  /**
   * Owned paths a scoped snapshot must not read from the work tree: jobs that have not reached this batch stage may
   * be mid-write or incomplete, and so may anything still writing build inputs. Jobs at or past the stage (a held
   * member of a failed batch, a job in QA) have finished files, which a shared registry may already point at.
   */
  private unsettledPaths(b: BatchRow, stage: StageDef): string[] {
    const members = new Set(JSON.parse(b.job_ids_json) as string[]);
    return this.L.jobs(this.name).flatMap((j) => {
      if (members.has(j.job_id) || j.status === "done") return [];
      const s = this.stage(j);
      const writing = j.status === "running" && s && stageWrites(s) !== "reports";
      return j.stage_index < b.stage_index || writing ? jobOwnedPaths(stage.batch?.ownedPaths ?? [], this.jobDef(j)) : [];
    });
  }

  private retryBatch(b: BatchRow, stage: StageDef, note: string, fresh: boolean): void {
    const limit = stage.retries ?? 2;
    if (b.attempts < limit) {
      this.L.updateBatch(b.id, { status: "draining", attempts: b.attempts + 1, note, fresh_next: fresh ? 1 : 0 });
      this.ev(null, "batch-retry", { batch: b.id, attempt: b.attempts + 1, of: limit, fresh });
      return;
    }
    this.failBatch(b, "batch_failed", note);
  }

  private buildDone(b: BatchRow, summary: string, gateOutput: string | null, fingerprint: string | null): void {
    this.L.updateBatch(b.id, { status: "qa", built_at: this.now(), summary, gate_output: gateOutput, fingerprint });
    this.ev(null, "batch-built", { batch: b.id, fingerprint, ...(this.L.batch(b.id)?.snapshot_dir ? { snapshot: this.L.batch(b.id)?.snapshot_dir, unfrozen: true } : {}) });
    for (const j of this.batchJobs(b)) {
      if (j.status === "batched" && j.batch_id === b.id) this.advance(j, summary);
    }
    const fresh = this.L.batch(b.id);
    if (fresh) this.maybeClose(fresh);
  }

  private maybeClose(b: BatchRow): void {
    const members = this.L.jobs(this.name).filter((j) => j.batch_id === b.id);
    if (members.length > 0) return;
    this.L.updateBatch(b.id, { status: "closed", closed_at: this.now() });
    const jobs = this.batchJobs(b);
    const passed = jobs.filter((j) => j.status === "done" || j.stage_index > this.segmentEnd(b.stage_index)).map((j) => j.job_id);
    this.ev(null, "batch-close", { batch: b.id, passed, others: jobs.filter((j) => !passed.includes(j.job_id)).map((j) => `${j.job_id}:${j.status}`) });
    if (passed.length) this.queueBackup(`fleet ${this.name}: batch ${b.id} closed (${passed.join(" ")})`);
  }

  private failBatch(b: BatchRow, kind: HoldKind, reason: string): void {
    this.L.updateBatch(b.id, { status: "failed", closed_at: this.now(), note: reason.slice(0, 8000) });
    this.ev(null, "batch-failed", { batch: b.id, kind, reason: reason.slice(0, 500) });
    for (const j of this.batchJobs(b)) {
      if (j.batch_id !== b.id || (j.status !== "batched" && j.status !== "pending")) continue;
      this.deps.verdicts?.batchFailed(this.name, j);
      this.hold(j, kind === "uncertain" ? "uncertain" : "batch_failed", reason);
    }
  }

  private queueBackup(message: string): void {
    const ref = this.pipeline.def.backupRef;
    const fn = this.deps.backup;
    if (!ref || !fn) return;
    this.backupsPending += 1;
    const cwd = this.pipeline.def.cwd;
    this.backupChain = this.backupChain
      .then(() => fn(cwd, ref, message))
      .then((sha) => this.ev(null, "backup", { ref, sha, message }))
      .catch((e) => this.ev(null, "backup-failed", { ref, error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        this.backupsPending -= 1;
      });
  }

  // --------------------------------------------------------------- dispatch

  /** Outage = ≥ min(3, seats) runs still waiting on a provider retry, or that many provider failures within 60 s. */
  private checkProvider(): void {
    const now = this.now();
    this.providerFails = this.providerFails.filter((t) => now - t < 60_000);
    if (now - this.lastProviderFail > 10 * 60_000) this.outageBackoffMs = 60_000;
    let retrying = 0;
    for (const j of this.L.jobs(this.name, "running")) {
      const sr = this.L.latestStageRun(this.name, j.job_id);
      const run = sr ? this.deps.launcher.agents.getRun(sr.run_id) : null;
      if (run && waitingOnRetry(this.deps.launcher.agents, run)) retrying += 1;
    }
    const threshold = Math.min(3, this.pipeline.def.seats ?? 3);
    if (!this.paused && (retrying >= threshold || this.providerFails.length >= threshold)) {
      this.setPaused(true, "provider_outage");
      this.outageUntil = now + this.outageBackoffMs;
      this.ev(null, "provider-outage", { retrying, failures: this.providerFails.length, resumeAfterMs: this.outageBackoffMs });
      this.outageBackoffMs = Math.min(this.outageBackoffMs * 2, 5 * 60_000);
      this.providerFails = [];
    } else if (this.paused && this.pauseReason === "provider_outage" && retrying === 0 && now >= this.outageUntil) {
      this.setPaused(false, null);
      this.ev(null, "provider-recovered", {});
    }
  }

  private ctx(job: JobRow): TemplateCtx {
    const b = job.batch_id !== null ? this.L.batch(job.batch_id) : null;
    const stage = b ? this.stages[b.stage_index] : undefined;
    return {
      pipeline: this.name,
      job: this.jobDef(job),
      stage: this.stage(job)?.id ?? "",
      prevSummary: job.last_summary ?? "",
      ...(b && stage ? { batch: this.batchCtx(b, stage).batch } : {}),
    };
  }

  /** The stage's policy plus the job's rendered write scope. */
  private jobPolicy(job: JobRow, stage: StageDef): RunPolicy | undefined {
    const policy = stagePolicy(this.pipeline.def.policy, stage);
    const paths = stage.writePaths?.length ? jobOwnedPaths(stage.writePaths, this.jobDef(job), "writePaths") : stage.review ? [] : null;
    if (!paths && !stage.review) return policy;
    return { ...policy, ...(paths ? { writePaths: paths } : {}), ...(stage.review ? { findings: true } : {}) };
  }

  private runOpts(stage: StageDef): Omit<NewRun, "cwd" | "prompt" | "name"> {
    const d = this.pipeline.def;
    return {
      // Another provider's run must not inherit a model id the pipeline chose for its own.
      ...((stage.provider ?? d.provider) ? { provider: stage.provider ?? d.provider } : {}),
      ...(stage.model ? { model: stage.model } : d.model && !offEndpoint(stage, d) ? { model: d.model } : {}),
      ...(stage.maxSteps ? { maxSteps: stage.maxSteps } : {}),
      ...(stage.timeoutMin ? { timeoutMs: stage.timeoutMin * 60_000 } : {}),
      readRoots: d.readRoots ?? [],
      writeRoots: d.writeRoots ?? [],
      ...(() => {
        const policy = stagePolicy(d.policy, stage);
        return policy ? { policy } : {};
      })(),
    };
  }

  /** The env and roots a new run of this stage would get. */
  private runContext(stage: StageDef, snap: Pick<NewRun, "env" | "readRoots" | "writeRoots"> | null): RunContext {
    const o = this.runOpts(stage);
    return { env: snap?.env ?? {}, readRoots: snap?.readRoots ?? o.readRoots ?? [], writeRoots: snap?.writeRoots ?? o.writeRoots ?? [] };
  }

  private dispatch(): void {
    const L = this.L;
    const now = this.now();
    const active = L.activeBatch(this.name);
    const frozen = active !== null && !active.scoped;
    if (!frozen) {
      for (const j of L.jobs(this.name, "parked")) {
        L.updateJob(this.name, j.job_id, { status: "pending" });
        this.ev(j.job_id, "unpark", { stage: this.stage(j)?.id });
      }
    }
    const seats = this.cap.seats();
    // A draining batch keeps one seat for its integrator.
    let free = seats - this.seatsUsed() - (active?.status === "draining" ? 1 : 0);
    // QA and repair work first, then jobs further along, then queue order.
    const qa = (j: JobRow) => (this.stage(j) && stageRole(this.stage(j) as StageDef) === "qa" ? 1 : 0);
    const candidates = L.jobs(this.name, "pending")
      .filter((j) => !this.isBatchStage(j.stage_index) && (j.not_before ?? 0) <= now)
      .sort((a, b) => this.preflights.rank(b) - this.preflights.rank(a) || qa(b) - qa(a) || b.stage_index - a.stage_index || a.ord - b.ord);
    for (const job of candidates) {
      const stage = this.stage(job);
      if (!stage) continue;
      if (frozen && stageWrites(stage) !== "reports") {
        L.updateJob(this.name, job.job_id, { status: "parked" });
        this.ev(job.job_id, "park", { stage: stage.id, batch: active?.id });
        continue;
      }
      if (free <= 0) continue;
      if (this.preflights.wouldProbe(job, stage)) {
        // A pass expires: probing a job that cannot launch now only burns a seat, and the probe again later.
        if (this.admission(job, stage).verdict === "defer") continue;
        if (!offEndpoint(stage, this.pipeline.def) && !this.cap.hasEndpointSlot(this.endpointWorkers())) {
          free = 0;
          continue;
        }
      }
      const pre = this.preflights.admit(job, stage);
      if (pre === "started") free -= 1;
      if (pre !== "go") continue;
      const go = this.clearance(job, stage);
      if (go === "deferred") continue;
      if (go === "starting") free -= 1; // the seat is spoken for while its Chrome comes up
      else if (go === "capped") free = 0;
      else if (this.launch(job, go)) {
        this.preflights.commit(job);
        free -= 1;
      }
    }
  }

  /** Context budget for a job's next run; claims nothing. */
  private admission(job: JobRow, stage: StageDef): { verdict: Admission; carries: boolean } {
    if (offEndpoint(stage, this.pipeline.def)) return { verdict: "fresh", carries: false };
    const impl = job.impl_run_id ? this.deps.launcher.agents.getRun(job.impl_run_id) : null;
    const carries = Boolean(!freshContext(stage) && !job.fresh_next && impl && TERMINAL.has(impl.status) && sameContext(impl, this.runContext(stage, this.snapshots.runOpts(job))));
    return { verdict: this.cap.admitJob(job.job_id, stage.id, carries ? impl : null, render(stage.prompt, this.ctx(job))), carries };
  }

  /** Every load check a job passes before launch: context budget, its Chrome, the endpoint cap. */
  private clearance(job: JobRow, stage: StageDef): "deferred" | "starting" | "capped" | LaunchOpts {
    const { verdict, carries } = this.admission(job, stage);
    if (verdict === "defer") return "deferred";
    let env: Record<string, string> | undefined;
    if (stage.browser) {
      if (!this.browsers) {
        this.hold(job, "uncertain", `stage ${stage.id} needs a browser but this daemon has no broker`);
        return "deferred";
      }
      const b = this.browsers.prepare(job.job_id);
      if (b.state === "starting") return "starting";
      if (b.state === "failed") {
        this.hold(job, "uncertain", `browser broker: ${b.error}`);
        return "deferred";
      }
      env = b.env;
    }
    if (!offEndpoint(stage, this.pipeline.def) && !this.cap.claim(this.endpointWorkers())) return "capped";
    if (verdict === "fresh" && carries) this.ev(job.job_id, "carry-budget", { stage: stage.id, reason: "kvBudgetTokens", budget: this.pipeline.def.kvBudgetTokens });
    return { fresh: verdict === "fresh", ...(env ? { env } : {}) };
  }

  private lastDispatchCarried(job: JobRow): boolean {
    const d = this.L.events(this.name, job.job_id, 30).find((e) => e.kind === "dispatch");
    return Boolean(d && (JSON.parse(d.data_json) as { carry?: boolean }).carry);
  }

  private launch(job: JobRow, opts: LaunchOpts = {}): boolean {
    const stage = this.stage(job);
    if (!stage) return false;
    const L = this.L;
    let prompt = render(stage.prompt, this.ctx(job));
    if (stage.review) prompt += REVIEW_SUFFIX;
    else if (stageRole(stage) === "qa") prompt += QA_SUFFIX;
    const policy = this.jobPolicy(job, stage);
    if (policy?.writePaths?.length && !isNativeProvider(stage.provider)) {
      prompt += `\n\nWrite scope for this stage: you may only change ${policy.writePaths.join(", ")} (relative to the working directory). Writes elsewhere under it are refused (file tools say so; shell commands may just fail with "Operation not permitted"). If the task needs another file, say so in submit_result instead of working around it.`;
    }
    // native stages (and retired "t3" ones): the runner adds its own write-scope / read-only wording to the agent's prompt.
    const note = job.next_note;
    const runName = `${this.name}:${job.job_id}:${stage.id}`;
    const impl = job.impl_run_id ? this.deps.launcher.agents.getRun(job.impl_run_id) : null;
    const snapOpts = this.snapshots.runOpts(job);
    // A carried run keeps the env and roots it was created with, so it could not see the snapshot.
    const wantCarry = !freshContext(stage) && !job.fresh_next && !opts.fresh && !snapOpts && impl && TERMINAL.has(impl.status);
    const budget = this.pipeline.def.maxCarryTokens ?? DEFAULT_MAX_CARRY_TOKENS;
    const size = impl ? threadTokens(impl) : 0;
    // A thread keeps the policy it was created with, so a stage whose effective policy differs (fleet reload) needs a new worker.
    const policyOk = !impl || samePolicy(runPolicy(impl), policy);
    const contextOk = !impl || sameContext(impl, this.runContext(stage, snapOpts));
    const carry = wantCarry && policyOk && contextOk && size <= budget;
    if (wantCarry && !policyOk) this.ev(job.job_id, "carry-policy", { stage: stage.id, run: impl?.id });
    else if (wantCarry && !contextOk) this.ev(job.job_id, "carry-env", { stage: stage.id, run: impl?.id });
    else if (wantCarry && !carry) this.ev(job.job_id, "carry-budget", { stage: stage.id, estTokens: size, budget });
    // An impl stage that would normally continue the job's thread but starts fresh gets a hand-off.
    if (!carry && !freshContext(stage) && job.impl_run_id) {
      prompt =
        `Earlier stages of job ${job.job_id} were done in a previous session that is now closed.` +
        (job.last_summary ? ` Last stage summary: ${job.last_summary}` : "") +
        " Re-read the files you need before you start.\n\n" +
        prompt;
    }
    const deleteBase = deleteBaseline(this.cwd(job), this.pipeline.def.maxDeletes);
    let runId: string;
    try {
      if (carry && impl) {
        const onlyNote = note && (job.attempts > 0 || note === OUTAGE_NOTE);
        const text = onlyNote ? note : note ? `${note}\n\n---\n\n${prompt}` : `Next stage: ${stage.id}\n\n${prompt}`;
        this.deps.launcher.continueRun(impl.id, text);
        runId = impl.id;
      } else {
        const full = note && note !== OUTAGE_NOTE ? `${prompt}\n\n---\nNote from the previous attempt:\n${note}` : prompt;
        const env = { ...snapOpts?.env, ...opts.env };
        runId = this.deps.launcher.newRun({ cwd: this.cwd(job), prompt: full, name: runName, ...this.runOpts(stage), ...(policy ? { policy } : {}), ...snapOpts, ...(Object.keys(env).length ? { env } : {}) });
        if (stage.browser) this.browsers?.bind(job.job_id, runId);
      }
    } catch (e) {
      this.hold(job, "uncertain", `dispatch failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    L.addStageRun({
      pipeline: this.name,
      job_id: job.job_id,
      stage: stage.id,
      attempt: job.attempts,
      run_id: runId,
      status: "dispatched",
      started_at: this.now(),
      delete_base_json: deleteBase,
    });
    L.updateJob(this.name, job.job_id, {
      status: "running",
      next_note: null,
      fresh_next: 0,
      not_before: null,
      // A worker on the stage's own model is not the job's thread: the next stage must not carry on with it.
      ...(stageRole(stage) === "impl" && !stage.provider && !stage.model ? { impl_run_id: runId } : {}),
      ...(stageRole(stage) === "impl" && !stage.review ? { writer_run_id: runId } : {}),
    });
    this.ev(job.job_id, "dispatch", { stage: stage.id, run: runId, carry: Boolean(carry), attempt: job.attempts, writes: stageWrites(stage), role: stageRole(stage) });
    return true;
  }
}

/** What dispatch cleared for a launch: start fresh instead of carrying, extra worker env. */
interface LaunchOpts {
  fresh?: boolean;
  env?: Record<string, string>;
}

function gateTimeout(stage: StageDef, fallback?: number): number {
  return stage.gateTimeoutMin ? stage.gateTimeoutMin * 60_000 : (fallback ?? 15 * 60_000);
}

function parseResult(run: RunRow): Result {
  let raw: Record<string, unknown> = {};
  try {
    raw = run.result_json ? (JSON.parse(run.result_json) as Record<string, unknown>) : {};
  } catch {
    raw = {};
  }
  const status = raw.status === "blocked" || raw.status === "failed" ? raw.status : "done";
  return {
    status,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    ...(typeof raw.details === "string" ? { details: raw.details } : {}),
    ...(raw.findings !== undefined ? { findings: raw.findings } : {}),
    submitted: raw.submitted !== false,
  };
}

/**
 * A run counts as "in provider backoff" only while it is still waiting: flagged
 * retrying AND nothing happened since the retry event. Workers clear the flag on
 * the first streamed output, but older workers only cleared it when the whole
 * multi-step turn ended — a recovered run doing tool calls kept the breaker open.
 */
export function waitingOnRetry(agents: AgentStore, run: { id: string; status: string; flags: string }): boolean {
  if (run.status !== "running" || !run.flags.includes("retrying")) return false;
  const last = agents.lastEvent(run.id);
  return !last || last.kind === "retry";
}
