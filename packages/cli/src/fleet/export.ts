// `fleet export` (FLEET.md §7): a manifest-compatible view of the ledger so
// existing renderers (OB314 progress/catalog) keep working during migration.
// Read-only: it prints / writes a NEW file; it never edits the source manifest.

import type { FleetLedger, JobRow } from "./ledger.ts";
import { loadPipeline } from "./pipeline.ts";

/** Batch stage indices of the pipeline the daemon last ran (undefined when the file is gone). */
export async function batchStagesOf(ledger: FleetLedger, name: string): Promise<Set<number> | undefined> {
  const path = ledger.daemon(name)?.pipeline_path;
  if (!path) return undefined;
  try {
    const p = await loadPipeline(path);
    return new Set(p.def.stages.flatMap((s, i) => (s.batch ? [i] : [])));
  } catch {
    return undefined;
  }
}

/** OB314 status vocabulary for a fleet job. */
export function ob314Status(j: JobRow, atBatchStage: boolean, started: boolean): string {
  if (j.status === "done") return "DONE";
  if (j.status === "failed") return "REJECTED";
  if (j.status === "held") return "NEEDS_ATTENTION";
  if (j.status === "parked") return "SPEC_PARKED";
  if (j.status === "batched" || (j.status === "pending" && atBatchStage)) return "READY_INTEGRATION";
  if (j.status === "pending" && !started) return "PENDING";
  if (j.batch_id !== null) return "QA";
  return "IN_PROGRESS";
}

/** `batchStages`: indices of the pipeline's batch stages (from the pipeline file); falls back to past batches. */
export function exportView(ledger: FleetLedger, name: string, format: string, batchStages?: Set<number>) {
  const jobs = ledger.jobs(name);
  batchStages ??= new Set(ledger.batches(name).map((b) => b.stage_index));
  const rows = jobs.map((j) => {
    const runs = ledger.stageRuns(name, j.job_id);
    const last = runs.at(-1);
    const fleet = {
      status: j.status,
      stage_index: j.stage_index,
      stage: last?.stage ?? null,
      attempts: j.attempts,
      repairs: j.repairs,
      outages: j.outages,
      hold_kind: j.hold_kind,
      hold_reason: j.hold_reason,
      batch_id: j.batch_id,
      impl_run_id: j.impl_run_id,
      rev: j.rev,
      updated_at: new Date(j.updated_at).toISOString(),
    };
    return { vars: JSON.parse(j.vars_json) as Record<string, unknown>, fleet, atBatch: batchStages.has(j.stage_index), started: runs.length > 0, j };
  });
  if (format === "ob314-manifest") {
    return {
      generated_at: new Date().toISOString(),
      generated_by: `openseek fleet export ${name}`,
      total: rows.length,
      entries: rows.map((r) => ({
        ...r.vars,
        id: r.j.job_id,
        status: ob314Status(r.j, r.atBatch, r.started),
        stage: r.fleet.stage,
        driver_managed: false,
        external_cohort: "openseek-fleet",
        fleet: r.fleet,
      })),
    };
  }
  if (format === "json") return rows.map((r) => ({ id: r.j.job_id, ...r.fleet }));
  throw new Error(`unknown export format ${format} (json | ob314-manifest)`);
}
