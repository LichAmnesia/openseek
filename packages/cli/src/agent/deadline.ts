// Run time budget (OPEN-ISSUES F-8). `timeout_ms` should bound "tools + model
// generation", not time spent queued at a saturated model server: wait above a
// per-request baseline extends the deadline, under a hard wall-clock cap.

export const TTFT_BASELINE_MS = 5_000;
/** The wall-clock cap is this many times `timeout_ms`. */
export const WALL_CAP_FACTOR = 3;
/** Floor between deadline re-checks, so a tiny remaining budget cannot spin. */
const MIN_CHECK_MS = 250;

export interface WorkerClock {
  now(): number;
  /** Run `fn` after `ms`; returns a cancel function. */
  setTimer(fn: () => void, ms: number): () => void;
}

export const realClock: WorkerClock = {
  now: () => Date.now(),
  setTimer(fn, ms) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/** `budget` = work time used up (a real over-run); `cap` = wall clock used up, which only waiting can cause. */
export type Expiry = "budget" | "cap";

export class RunBudget {
  private creditMs = 0;
  private waitedMs = 0;
  private waitStart: number | null = null;

  constructor(
    private readonly timeoutMs: number,
    private readonly startedAt: number,
    readonly baselineMs: number = TTFT_BASELINE_MS,
  ) {}

  beginWait(now: number): void {
    if (this.waitStart === null) this.waitStart = now;
  }

  /** Close the open wait; returns its length, or null if none was open. */
  endWait(now: number): number | null {
    if (this.waitStart === null) return null;
    const wait = Math.max(0, now - this.waitStart);
    this.waitStart = null;
    this.waitedMs += wait;
    this.creditMs += Math.max(0, wait - this.baselineMs);
    return wait;
  }

  isWaiting(): boolean {
    return this.waitStart !== null;
  }

  /** Total wait so far in this worker process, including an open wait. */
  waited(now: number): number {
    return this.waitedMs + (this.waitStart === null ? 0 : Math.max(0, now - this.waitStart));
  }

  /** Deadline extension so far, including the part of an open wait above the baseline. */
  credit(now: number): number {
    const open = this.waitStart === null ? 0 : Math.max(0, now - this.waitStart - this.baselineMs);
    return this.creditMs + open;
  }

  private capAt(): number {
    return this.startedAt + this.timeoutMs * WALL_CAP_FACTOR;
  }

  private deadlineAt(now: number): number {
    return this.startedAt + this.timeoutMs + this.credit(now);
  }

  expiry(now: number): Expiry | null {
    if (now >= this.capAt()) return "cap";
    if (now >= this.deadlineAt(now)) return "budget";
    return null;
  }

  /** How long until the deadline must be looked at again. It only moves later, so a re-check is never late. */
  msUntilCheck(now: number): number {
    return Math.max(MIN_CHECK_MS, Math.min(this.capAt(), this.deadlineAt(now)) - now);
  }

  /** The run's terminal error: `provider:` when queueing used up the clock, `timeout:` for a genuine over-run. */
  describe(expiry: Expiry, now: number, activeTool: string | null): string {
    const waited = fmtMin(this.waited(now));
    if (expiry === "cap") {
      const where = this.isWaiting() ? "last request still waiting for a first token" : `last active: ${activeTool ?? "model generation"}`;
      return `provider: model queue exhausted the run: ${fmtMin(this.timeoutMs * WALL_CAP_FACTOR)} wall-clock cap reached with ${waited} waiting on the model (${where})`;
    }
    const where = activeTool ? `tool ${activeTool} still running` : this.isWaiting() ? "last request just sent" : "model generating";
    return `timeout: run budget of ${fmtMin(this.timeoutMs)} exhausted (${where}; ${waited} of model wait excluded above the ${Math.round(this.baselineMs / 1000)}s per-request baseline)`;
  }
}

function fmtMin(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}
