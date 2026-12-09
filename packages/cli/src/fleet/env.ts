// The FLEET_* env of everything the daemon runs for a stage: build, preflight,
// gate, fingerprint, teardown and the worker itself. One builder, so a command
// that reads $FLEET_BATCH sees the same value wherever it runs.

import type { BatchRow } from "./ledger.ts";

type EnvBatch = Pick<BatchRow, "id" | "job_ids_json" | "snapshot_dir">;

/** What identifies a batch's build: FLEET_BATCH, FLEET_BATCH_JOBS and, for a snapshot build, FLEET_SNAPSHOT_DIR. */
export function batchEnv(b: EnvBatch): Record<string, string> {
  return {
    FLEET_BATCH: String(b.id),
    FLEET_BATCH_JOBS: (JSON.parse(b.job_ids_json) as string[]).join(" "),
    ...(b.snapshot_dir ? { FLEET_SNAPSHOT_DIR: b.snapshot_dir } : {}),
  };
}

export function fleetEnv(pipeline: string, o: { stage?: string; job?: string; run?: string; batch?: EnvBatch | null }): Record<string, string> {
  return {
    FLEET_PIPELINE: pipeline,
    ...(o.job ? { FLEET_JOB: o.job } : {}),
    ...(o.stage ? { FLEET_STAGE: o.stage } : {}),
    ...(o.run ? { FLEET_RUN: o.run } : {}),
    ...(o.batch ? batchEnv(o.batch) : {}),
  };
}

/** A fingerprint must see the same env when it is re-checked during QA as when the build recorded it. */
export function fingerprintEnv(pipeline: string, b: EnvBatch & Pick<BatchRow, "stage" | "run_id">): Record<string, string> {
  return fleetEnv(pipeline, { stage: b.stage, batch: b, ...(b.run_id ? { run: b.run_id } : {}) });
}
