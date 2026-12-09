// Stage preflight (OPEN-ISSUES F-2): a command the daemon runs before it launches
// a stage's worker, so a broken environment costs a short probe instead of a
// worker that burns its whole budget finding out. It is asynchronous like a gate.
// The job stays `pending` and holds a seat without a worker; failing holds
// `env_failed` with no attempt spent, and N failures in a row on one stage pause
// the fleet. The verdicts are not persisted: a daemon restart just probes again.
// The ledger only lists probes in flight, for `fleet stop` in another process.

import type { GateResult, GateRunner } from "./gate.ts";
import type { JobRow } from "./ledger.ts";
import type { StageDef } from "./pipeline.ts";

export const DEFAULT_PREFLIGHT_TIMEOUT_MIN = 5;
export const DEFAULT_ENV_FAIL_PAUSE = 2;
/** A pass this old (dispatch was paused meanwhile) says little about the environment now. */
const PASS_TTL_MS = 120_000;

export interface PreflightHost {
  runGate: GateRunner;
  now(): number;
  job(id: string): JobRow | null;
  /** Rendered command, cwd and env for the job's current stage. */
  command(job: JobRow, stage: StageDef): { cmd: string; cwd: string; env: Record<string, string> };
  event(jobId: string, kind: string, data: unknown): void;
  /** Hold env_failed; `pauseStage` set when this failure reached the consecutive limit. */
  failed(job: JobRow, stage: StageDef, reason: string, pauseStage: string | null): void;
  /** Register the promise so drain() and finished() see it. */
  track(key: string, p: Promise<void>): void;
  /** A probe started (timeout known) or ended (null). */
  inFlight(job: JobRow, stage: StageDef, timeoutMs: number | null): void;
  /** Consecutive failures on one stage that pause the fleet; 0 = never. */
  pauseAfter(): number;
}

export type PreflightState = "go" | "started" | "waiting";

export class Preflights {
  private readonly running = new Set<string>();
  private readonly passed = new Map<string, { rev: number; stageIndex: number; at: number }>();
  private readonly streak = new Map<string, number>();

  constructor(private readonly host: PreflightHost) {}

  /** Probes in flight; each keeps one seat from being given to another worker. */
  get inFlight(): number {
    return this.running.size;
  }

  private validPass(job: JobRow): boolean {
    const p = this.passed.get(job.job_id);
    return Boolean(p && p.rev === job.rev && p.stageIndex === job.stage_index && this.host.now() - p.at <= PASS_TTL_MS);
  }

  /** Passed jobs dispatch first: their probe held a seat, which should not go to another job meanwhile. */
  rank(job: JobRow): number {
    return this.validPass(job) ? 1 : 0;
  }

  /** Would admit() start a probe? The scheduler checks capacity first: a pass that cannot be used only expires. */
  wouldProbe(job: JobRow, stage: StageDef): boolean {
    return Boolean(stage.preflight?.trim()) && !this.running.has(job.job_id) && !this.validPass(job);
  }

  /** May this job launch now? Otherwise a probe is running, or has just been started. */
  admit(job: JobRow, stage: StageDef): PreflightState {
    if (!stage.preflight?.trim()) return "go";
    if (this.running.has(job.job_id)) return "waiting";
    if (this.validPass(job)) return "go"; // Kept until commit(): capacity or a starting Chrome may defer the launch.
    this.start(job, stage);
    return "started";
  }

  /** The job launched: one pass, one launch. */
  commit(job: JobRow): void {
    this.passed.delete(job.job_id);
  }

  /** Root unpaused: the streak starts over, so one flake right after a fix does not re-pause. */
  resetStreaks(): void {
    this.streak.clear();
  }

  private start(job: JobRow, stage: StageDef): void {
    const { cmd, cwd, env } = this.host.command(job, stage);
    const timeoutMs = (stage.preflightTimeoutMin ?? DEFAULT_PREFLIGHT_TIMEOUT_MIN) * 60_000;
    const id = job.job_id;
    const t0 = this.host.now();
    this.running.add(id);
    this.host.inFlight(job, stage, timeoutMs);
    const p = this.host
      .runGate(cmd, cwd, env, timeoutMs)
      .catch((e): GateResult => ({ ok: false, code: null, output: e instanceof Error ? e.message : String(e), timedOut: false }))
      .then((g) => this.settle(id, job.rev, stage, cmd, g, t0))
      .finally(() => {
        this.running.delete(id);
        this.host.inFlight(job, stage, null);
      });
    this.host.track(`preflight:${id}`, p);
  }

  private settle(id: string, rev: number, stage: StageDef, cmd: string, g: GateResult, t0: number): void {
    const now = this.host.now();
    const ms = now - t0;
    const fresh = this.host.job(id);
    // Root action or a batch freeze moved the job on while the probe ran: its answer is about nothing now.
    if (!fresh || fresh.rev !== rev || fresh.status !== "pending") return;
    if (g.ok) {
      this.streak.delete(stage.id);
      this.passed.set(id, { rev, stageIndex: fresh.stage_index, at: now });
      this.host.event(id, "preflight-pass", { stage: stage.id, ms });
      return;
    }
    const streak = (this.streak.get(stage.id) ?? 0) + 1;
    this.streak.set(stage.id, streak);
    const limit = this.host.pauseAfter();
    this.host.event(id, "preflight-fail", { stage: stage.id, ms, code: g.code, timedOut: g.timedOut, consecutive: streak });
    const reason = `Preflight failed${g.timedOut ? " (timed out)" : ""} for stage ${stage.id}, no worker was started and no attempt spent:\n$ ${cmd}\n${g.output || "(no output)"}\n\nFix the environment, then resume.`;
    this.host.failed(fresh, stage, reason, limit > 0 && streak >= limit ? stage.id : null);
  }
}
