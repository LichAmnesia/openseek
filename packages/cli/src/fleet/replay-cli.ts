// `openseek fleet replay`: argument checks, progress lines, the verdict summary and the optional JSONL. Replay is in replay.ts.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FleetLedger } from "./ledger.ts";
import {
  type ReplayDeps,
  type ReplayOutcome,
  type ReplayVerdict,
  readReplayJobs,
  runReplay,
} from "./replay.ts";

export const REPLAY_USAGE =
  "usage: openseek fleet replay <jobs.jsonl> --pipeline NAME [--concurrency 1] [--limit N] [--force] [--work-dir DIR] [--output verdicts.jsonl]";

export interface ReplayArgs {
  jobsFile: string | undefined;
  pipeline: string | undefined;
  concurrency: string | undefined;
  limit: string | undefined;
  workDir: string | undefined;
  output: string | undefined;
  force: boolean;
}

const ORDER: ReplayVerdict[] = [
  "fixed",
  "kept_passing",
  "regressed",
  "still_failing",
  "infra_error",
];

export function formatReplaySummary(outcomes: ReplayOutcome[], skipped: number): string {
  const counts = new Map<ReplayVerdict, number>();
  for (const o of outcomes) counts.set(o.verdict, (counts.get(o.verdict) ?? 0) + 1);
  const lines = [`replayed ${outcomes.length}, skipped ${skipped} already in the ledger`];
  for (const v of ORDER) lines.push(`  ${v.padEnd(14)} ${counts.get(v) ?? 0}`);
  return lines.join("\n");
}

export async function runReplayCommand(
  ledger: FleetLedger,
  args: ReplayArgs,
  deps?: ReplayDeps,
): Promise<number> {
  const concurrency = Number(args.concurrency ?? 1);
  const limit = args.limit === undefined ? undefined : Number(args.limit);
  if (
    !args.jobsFile ||
    !args.pipeline ||
    !(Number.isInteger(concurrency) && concurrency >= 1) ||
    (limit !== undefined && !(Number.isInteger(limit) && limit >= 0))
  ) {
    console.error(REPLAY_USAGE);
    return 2;
  }
  const parsed = readReplayJobs(args.jobsFile);
  if ("error" in parsed) {
    console.error(`fleet replay: ${parsed.error}`);
    return 2;
  }
  const pending = args.force
    ? parsed.jobs.length
    : parsed.jobs.filter((j) => !ledger.job(args.pipeline as string, j.id)).length;
  if (args.output) {
    mkdirSync(dirname(args.output), { recursive: true });
    writeFileSync(args.output, "", { flag: "a" });
  }
  const outcomes = await runReplay(
    ledger,
    parsed.jobs,
    {
      pipeline: args.pipeline,
      concurrency,
      force: args.force,
      ...(limit !== undefined ? { limit } : {}),
      ...(args.workDir ? { workRoot: args.workDir } : {}),
      onOutcome: (o, done, total) => {
        console.log(`[${done}/${total}] ${o.id} ${o.verdict} — ${o.reason}`);
        if (args.output) {
          const { output: _output, ...row } = o;
          appendFileSync(args.output, `${JSON.stringify(row)}\n`);
        }
      },
    },
    deps,
  );
  console.log(formatReplaySummary(outcomes, parsed.jobs.length - pending));
  return 0;
}
