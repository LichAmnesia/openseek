// `openseek fleet dataset`: argument checks, files, and the summary. The rows come from dataset.ts.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentStore } from "../agent/store.ts";
import { buildDataset, type DatasetBuild, type DatasetFormat, gateCommands, openContentDb, resolvePipelines } from "./dataset.ts";
import type { FleetLedger } from "./ledger.ts";

const FORMATS: Record<string, DatasetFormat[]> = { sft: ["sft"], dpo: ["dpo"], grpo: ["grpo"], all: ["sft", "dpo", "grpo"] };

export interface DatasetArgs {
  pipeline: string | undefined;
  format: string | undefined;
  output: string | undefined;
  holdoutRatio: string | undefined;
  seed: string | undefined;
  contentDb: string | undefined;
}

export function formatDatasetSummary(b: DatasetBuild): string {
  const m = b.manifest;
  const out = [`pipelines: ${m.pipelines.join(", ")}`, `jobs: ${m.jobs.train} train, ${m.jobs.holdout} holdout (seed ${m.seed}, ratio ${m.holdout_ratio})`];
  for (const [kind, n] of Object.entries(m.rows)) out.push(`${kind}: ${n.train} train, ${n.holdout} holdout`);
  for (const [kind, reasons] of Object.entries(m.skipped)) out.push(`skipped ${kind}: ${Object.entries(reasons).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
  out.push(`grpo rows without a gate command: ${m.grpo_rows_without_gate_cmd}, without a backup commit: ${m.grpo_rows_without_snapshot}`);
  out.push(`redacted strings: ${m.redactions}`);
  out.push("§4.3 data thresholds:");
  for (const t of m.thresholds) out.push(`  ${t.met ? "met " : "SHORT"} ${t.name}: ${t.actual} of ${t.required}`);
  for (const note of m.notes) out.push(`note: ${note}`);
  return out.join("\n");
}

export async function runDatasetCommand(ledger: FleetLedger, agents: AgentStore, args: DatasetArgs): Promise<number> {
  const usage = "usage: openseek fleet dataset <pipeline> --format sft|dpo|grpo|all --output DIR [--holdout-ratio 0.2] [--seed 42] [--osp-content-db PATH]";
  const formats = FORMATS[args.format ?? ""];
  const ratio = Number(args.holdoutRatio ?? 0.2);
  if (!args.pipeline || !formats || !args.output || !(ratio >= 0 && ratio < 1)) {
    console.error(usage);
    return 2;
  }
  const pipelines = resolvePipelines(ledger, args.pipeline);
  if (pipelines.length === 0) {
    console.error(`fleet dataset: no pipeline named ${args.pipeline} or ${args.pipeline}-*`);
    return 2;
  }
  const content = args.contentDb ? openContentDb(args.contentDb) : undefined;
  try {
    const build = buildDataset({
      ledger,
      agents,
      pipelines,
      seed: args.seed ?? "42",
      holdoutRatio: ratio,
      gates: await gateCommands(ledger, pipelines),
      ...(content ? { content } : {}),
      ...(args.contentDb && !content ? { notes: [`--osp-content-db ${args.contentDb} could not be read: reasoning comes from the stored messages only`] } : {}),
    });
    for (const format of formats) {
      const dir = join(args.output, format);
      mkdirSync(dir, { recursive: true });
      for (const side of ["train", "holdout"] as const) writeFileSync(join(dir, `${side}.jsonl`), build.rows[format][side].map((r) => `${JSON.stringify(r)}\n`).join(""));
    }
    mkdirSync(args.output, { recursive: true });
    writeFileSync(join(args.output, "manifest.json"), `${JSON.stringify(build.manifest, null, 1)}\n`);
    console.log(formatDatasetSummary(build));
    return 0;
  } finally {
    content?.close();
  }
}
