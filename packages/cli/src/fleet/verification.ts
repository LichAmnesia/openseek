// Fleet's deterministic verdicts for osp (FLEET.md §15, F-11). A worker reports its own outcome when it exits, which
// says only that it called submit_result. The gate, the delete guard and the reviewer decide later, so each decision
// goes to osp as status "verified" and replaces the worker's claim. The scheduler's tick is synchronous: reporting here
// starts a request and returns. Requests for one run go in order, so the last verdict is the one osp keeps.

import { type OspTarget, type OspVerification, reportTaskVerification, runExecutionId } from "../agent/osp.ts";
import { type AgentStore, type RunOutcome, type RunRow, runEnv } from "../agent/store.ts";
import type { FleetLedger, JobRow } from "./ledger.ts";

export interface PolicyDenyCounts {
  policy: number;
  path: number;
  command: number;
}

/** `policy-deny` events of a run: one without `rule` came from PathPolicy, one with `rule` from CommandPolicy. */
export function countPolicyDenies(agents: AgentStore, runId: string): PolicyDenyCounts {
  const rows = agents.db.query("SELECT data_json FROM events WHERE run_id = ? AND kind = 'policy-deny'").all(runId) as Array<{ data_json: string }>;
  const counts: PolicyDenyCounts = { policy: rows.length, path: 0, command: 0 };
  for (const row of rows) {
    let rule: unknown;
    try {
      rule = (JSON.parse(row.data_json) as { rule?: unknown }).rule;
    } catch {
      rule = undefined;
    }
    if (rule === undefined) counts.path += 1;
    else counts.command += 1;
  }
  return counts;
}

/** A gate that timed out has no exit code; osp stores -1..=255. */
function gateCode(code: number | null | undefined): number | undefined {
  if (code === undefined) return undefined;
  return code !== null && Number.isInteger(code) && code >= -1 && code <= 255 ? code : -1;
}

/** Who wrote the job's work; older ledgers only know the job's thread. */
function writerOf(job: JobRow): string | null {
  return job.writer_run_id ?? job.impl_run_id;
}

type ReviewCounts = { wrong: number; misleading: number; minor: number };

export class FleetVerdicts {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly ledger: FleetLedger,
    private readonly agents: AgentStore,
    private readonly targetFor: (run: RunRow) => OspTarget | null,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly log: (line: string) => void = (line) => console.error(line),
  ) {}

  passed(pipeline: string, job: JobRow, stageRunId: number, code?: number): void {
    this.report(pipeline, job, this.runOf(pipeline, job, stageRunId), { outcome: "success", verifierStatus: "passed", ...(code === undefined ? {} : { gateExitCode: gateCode(code) as number }) });
  }

  /** No gate ran, so nothing was checked: the worker's own outcome stands, and it is not called passed. */
  unverified(pipeline: string, job: JobRow, stageRunId: number, outcome: RunOutcome | null): void {
    this.report(pipeline, job, this.runOf(pipeline, job, stageRunId), { outcome: outcome ?? "unknown", verifierStatus: "unverified" });
  }

  gateFailed(pipeline: string, job: JobRow, stageRunId: number, code: number | null): void {
    this.report(pipeline, job, this.runOf(pipeline, job, stageRunId), { outcome: "failure", verifierStatus: "gate_failed", gateExitCode: gateCode(code) as number });
  }

  deleteBlocked(pipeline: string, job: JobRow, stageRunId: number): void {
    this.report(pipeline, job, this.runOf(pipeline, job, stageRunId), { outcome: "failure", verifierStatus: "delete_blocked" });
  }

  /** The check itself could not run or no longer applies; says nothing about the worker. */
  envFailed(pipeline: string, job: JobRow, stageRunId: number): void {
    this.report(pipeline, job, this.runOf(pipeline, job, stageRunId), { outcome: "unknown", verifierStatus: "env_failed" });
  }

  /** The stuck detector ended the run. Only denials make that a policy verdict. */
  stuck(pipeline: string, job: JobRow, stageRunId: number): void {
    const runId = this.runOf(pipeline, job, stageRunId);
    if (runId && countPolicyDenies(this.agents, runId).policy > 0) this.report(pipeline, job, runId, { outcome: "failure", verifierStatus: "policy_blocked" });
  }

  /** A review's result belongs to the run that wrote the work, not to the reviewer. */
  implReviewed(pipeline: string, job: JobRow, counts: ReviewCounts, blocking: boolean): void {
    this.report(pipeline, job, writerOf(job), {
      outcome: blocking ? "failure" : "success",
      verifierStatus: blocking ? "product_fail" : "passed",
      reviewWrongCount: counts.wrong,
      reviewMisleadingCount: counts.misleading,
      reviewMinorCount: counts.minor,
    });
  }

  /** Independent QA found failures in the job's work. */
  implRejected(pipeline: string, job: JobRow): void {
    this.report(pipeline, job, writerOf(job), { outcome: "failure", verifierStatus: "product_fail" });
  }

  /** Root's word is not a check: accept is a success nothing verified, reject a failure of the work. */
  rootDecided(pipeline: string, job: JobRow, decision: "accept" | "reject"): void {
    const verdict: OspVerification = decision === "accept" ? { outcome: "success", verifierStatus: "unverified" } : { outcome: "failure", verifierStatus: "product_fail" };
    this.report(pipeline, job, this.judgedRun(pipeline, job), verdict);
  }

  /** The batch broke, and which member broke it is not known: this says nothing about the job's own work. */
  batchFailed(pipeline: string, job: JobRow): void {
    this.report(pipeline, job, this.judgedRun(pipeline, job), { outcome: "unknown", verifierStatus: "env_failed" });
  }

  /** Waits for every report, each bounded by its own timeout. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
  }

  private judgedRun(pipeline: string, job: JobRow): string | null {
    return writerOf(job) ?? this.ledger.latestStageRun(pipeline, job.job_id)?.run_id ?? null;
  }

  private runOf(pipeline: string, job: JobRow, stageRunId: number): string | null {
    return this.ledger.stageRuns(pipeline, job.job_id).find((sr) => sr.id === stageRunId)?.run_id ?? null;
  }

  /** Never throws: a verdict that cannot be sent must not stop the fleet. */
  private report(pipeline: string, job: JobRow, runId: string | null, verdict: OspVerification): void {
    if (!runId) return;
    try {
      const run = this.agents.getRun(runId);
      const target = run ? this.targetFor(run) : null;
      if (!target) return;
      const full = this.withContext(pipeline, job, runId, verdict);
      const previous = this.tails.get(runId) ?? Promise.resolve();
      const send = () => reportTaskVerification(target, runId, full, this.fetchFn);
      const tail: Promise<void> = previous
        .then(async () => {
          if ((await send()) || (await send())) return;
          // Ids and the enum only. The ledger still has the verdict.
          this.log(`[fleet ${pipeline}] osp verdict dropped after a retry: run=${runId} status=${verdict.verifierStatus}`);
        })
        .then(() => {
          if (this.tails.get(runId) === tail) this.tails.delete(runId);
        });
      this.tails.set(runId, tail);
    } catch {
      // Dropped, as for any osp report.
    }
  }

  private executionOf(runId: string): string {
    const run = this.agents.getRun(runId);
    return runExecutionId(runId, run ? runEnv(run) : {});
  }

  private withContext(pipeline: string, job: JobRow, runId: string, verdict: OspVerification): OspVerification {
    const denies = countPolicyDenies(this.agents, runId);
    const history = this.ledger.stageRuns(pipeline, job.job_id);
    const current = history.filter((sr) => sr.run_id === runId).at(-1);
    const before = current ? history.filter((sr) => sr.id < current.id) : [];
    const repairRound = before.filter((sr) => sr.status === "product_fail").length;
    const isThread = runId === writerOf(job);
    const previous = isThread && repairRound > 0 && current ? before.filter((sr) => sr.stage === current.stage && sr.run_id !== runId).at(-1) : undefined;
    // osp keeps a field it is not sent, and a carried thread keeps its id: the last round's findings must not outlive the repair.
    const cleared = isThread && repairRound > 0 && verdict.reviewWrongCount === undefined && (verdict.verifierStatus === "passed" || verdict.verifierStatus === "unverified") ? { reviewWrongCount: 0, reviewMisleadingCount: 0, reviewMinorCount: 0 } : {};
    return {
      ...cleared,
      ...verdict,
      policyDenyCount: denies.policy,
      pathDenyCount: denies.path,
      commandDenyCount: denies.command,
      repairRound,
      ...(previous ? { repairedFromExecutionId: this.executionOf(previous.run_id) } : {}),
    };
  }
}
