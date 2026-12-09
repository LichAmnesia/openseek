// `openseek fleet replay` (FLEET.md "Gate replay"): labels work an agent already did, outside Fleet, by running a gate
// on it — no model is called. Each job names a repo, a base commit, the files the agent touched as they were before
// and after its work, and a gate command. In a fresh detached worktree at the base, the gate runs once on the
// "before" files and once on the "after" files; the pair of exit codes is the label, as in `osp agent-ab`'s precheck:
//   fixed          before fails, after passes   the work made the gate pass
//   kept_passing   both pass                    nothing broke, but the gate cannot tell this work from none
//   regressed      before passes, after fails   the work broke something the gate checks
//   still_failing  both fail                    the gate says nothing about this work (or the env is broken)
//   infra_error    no worktree, setup failed, a file outside the repo, or the gate could not run (exit 126/127)
// Touched files are written in full on both sides, so drift between the base commit and the agent's working tree
// only matters for files it did not touch. Verdicts go to the ledger (a job, two stage runs, a `replay-verdict`
// event), which is what a re-run skips on. Setup and gate commands run unsandboxed as the invoking user.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { type GateResult, type GateRunner, runGate } from "./gate.ts";
import type { FleetLedger, StageRunRow } from "./ledger.ts";

export interface ReplayFile {
  /** Relative to the repo root. */
  path: string;
  /** Full content before the work; null = the file did not exist. */
  before: string | null;
  /** Full content after the work; null = the work deleted it. */
  after: string | null;
}

export interface ReplayJob {
  id: string;
  repo: string;
  base: string;
  files: ReplayFile[];
  gate: string;
  /** Gate and setup cwd, relative to the repo root. */
  cwd_rel?: string;
  /** Prepares the fresh worktree (dependencies), once, before the "before" gate. */
  setup_cmd?: string;
  timeout_s?: number;
  /** Where the work came from, e.g. {"kind":"opencode","session":"ses_…"}. Stored as is. */
  source?: Record<string, unknown>;
}

export type ReplayVerdict =
  | "fixed"
  | "kept_passing"
  | "regressed"
  | "still_failing"
  | "infra_error";

export interface ReplayOutcome {
  id: string;
  verdict: ReplayVerdict;
  reason: string;
  before: GateSummary | null;
  after: GateSummary | null;
  source: Record<string, unknown> | null;
  /** Gate output tails (gate.ts keeps the last 4000 chars), for the ledger. */
  output?: { before: string; after: string };
}

interface GateSummary {
  code: number | null;
  timed_out: boolean;
  ms: number;
}

export interface ReplayDeps {
  gate: GateRunner;
  /** git in `cwd`; returns exit code and combined output. */
  git: (cwd: string, args: string[]) => Promise<{ code: number; out: string }>;
  now: () => number;
}

const DEFAULT_TIMEOUT_S = 600;
const NOT_RUNNABLE = new Set([126, 127]);

export const defaultReplayDeps: ReplayDeps = {
  gate: runGate,
  git: async (cwd, args) => {
    const p = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code: await p.exited, out: `${out}${err}`.trim() };
  },
  now: () => Date.now(),
};

/** Parses and checks a jobs file: one JSON object per line. Returns the jobs, or the first problem. */
export function parseReplayJobs(text: string): { jobs: ReplayJob[] } | { error: string } {
  const jobs: ReplayJob[] = [];
  const seen = new Set<string>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    let j: ReplayJob;
    try {
      j = JSON.parse(line) as ReplayJob;
    } catch {
      return { error: `line ${i + 1}: not JSON` };
    }
    const bad = checkJob(j);
    if (bad) return { error: `line ${i + 1}: ${bad}` };
    if (seen.has(j.id)) return { error: `line ${i + 1}: duplicate id ${j.id}` };
    seen.add(j.id);
    jobs.push(j);
  }
  return { jobs };
}

function checkJob(j: ReplayJob): string | null {
  if (!j || typeof j !== "object") return "not an object";
  for (const k of ["id", "repo", "base", "gate"] as const)
    if (typeof j[k] !== "string" || !j[k]) return `${k} must be a non-empty string`;
  if (!Array.isArray(j.files) || j.files.length === 0) return "files must be a non-empty array";
  for (const f of j.files) {
    if (typeof f?.path !== "string" || !safeRel(f.path))
      return `file path ${JSON.stringify(f?.path)} must stay inside the repo`;
    if (
      !(f.before === null || typeof f.before === "string") ||
      !(f.after === null || typeof f.after === "string")
    )
      return `file ${f.path}: before/after must be a string or null`;
  }
  if (
    j.cwd_rel !== undefined &&
    (typeof j.cwd_rel !== "string" || (j.cwd_rel !== "" && !safeRel(j.cwd_rel)))
  )
    return "cwd_rel must stay inside the repo";
  if (j.timeout_s !== undefined && !(typeof j.timeout_s === "number" && j.timeout_s > 0))
    return "timeout_s must be a positive number";
  return null;
}

function safeRel(p: string): boolean {
  if (!p || isAbsolute(p)) return false;
  const n = normalize(p);
  return n !== ".." && !n.startsWith(`..${sep}`) && !n.split(sep).includes(".git");
}

function writeSide(root: string, files: ReplayFile[], side: "before" | "after"): void {
  for (const f of files) {
    const target = join(root, f.path);
    const content = f[side];
    if (content === null) rmSync(target, { force: true });
    else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
}

function summary(r: GateResult, ms: number): GateSummary {
  return { code: r.code, timed_out: r.timedOut, ms };
}

export function verdictOf(
  before: GateResult,
  after: GateResult,
): { verdict: ReplayVerdict; reason: string } {
  for (const [side, r] of [
    ["before", before],
    ["after", after],
  ] as const) {
    if (r.code !== null && NOT_RUNNABLE.has(r.code))
      return {
        verdict: "infra_error",
        reason: `gate not runnable on the ${side} side (exit ${r.code})`,
      };
  }
  if (after.ok)
    return before.ok
      ? { verdict: "kept_passing", reason: "gate passes before and after" }
      : { verdict: "fixed", reason: "gate fails before, passes after" };
  const how = after.timedOut ? "times out" : `exits ${after.code}`;
  return before.ok
    ? { verdict: "regressed", reason: `gate passes before, ${how} after` }
    : { verdict: "still_failing", reason: `gate fails before and ${how} after` };
}

/** Replays one job. Never throws for a job problem: those are `infra_error`. The worktree is always removed. */
export async function replayOne(
  job: ReplayJob,
  workRoot: string,
  deps: ReplayDeps,
): Promise<ReplayOutcome> {
  const base: Omit<ReplayOutcome, "verdict" | "reason"> = {
    id: job.id,
    before: null,
    after: null,
    source: job.source ?? null,
  };
  const infra = (reason: string): ReplayOutcome => ({ ...base, verdict: "infra_error", reason });
  if (!existsSync(job.repo)) return infra(`repo ${job.repo} does not exist`);
  const dir = mkdtempSync(join(workRoot, "replay-"));
  rmSync(dir, { recursive: true, force: true }); // git worktree add wants to create it
  const add = await deps.git(job.repo, ["worktree", "add", "--detach", "--quiet", dir, job.base]);
  if (add.code !== 0) return infra(`worktree at ${job.base}: ${add.out.split("\n")[0]}`);
  try {
    const cwd = job.cwd_rel ? join(dir, job.cwd_rel) : dir;
    mkdirSync(cwd, { recursive: true });
    const timeoutMs = (job.timeout_s ?? DEFAULT_TIMEOUT_S) * 1000;
    const env = { FLEET_REPLAY_JOB: job.id, FLEET_REPLAY_DIR: dir };
    if (job.setup_cmd) {
      const s = await deps.gate(job.setup_cmd, cwd, env, timeoutMs);
      if (!s.ok)
        return infra(
          `setup ${s.timedOut ? "timed out" : `exited ${s.code}`}: ${s.output.split("\n").slice(-1)[0] ?? ""}`,
        );
    }
    writeSide(dir, job.files, "before");
    let t = deps.now();
    const before = await deps.gate(
      job.gate,
      cwd,
      { ...env, FLEET_REPLAY_SIDE: "before" },
      timeoutMs,
    );
    const beforeMs = deps.now() - t;
    writeSide(dir, job.files, "after");
    t = deps.now();
    const after = await deps.gate(job.gate, cwd, { ...env, FLEET_REPLAY_SIDE: "after" }, timeoutMs);
    const afterMs = deps.now() - t;
    return {
      ...base,
      ...verdictOf(before, after),
      before: summary(before, beforeMs),
      after: summary(after, afterMs),
      output: { before: before.output, after: after.output },
    };
  } finally {
    await deps.git(job.repo, ["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    await deps.git(job.repo, ["worktree", "prune"]);
  }
}

function stageStatus(g: GateSummary | null, verdict: ReplayVerdict): StageRunRow["status"] {
  if (!g || verdict === "infra_error") return "failed";
  return g.code === 0 && !g.timed_out ? "passed" : "gate_failed";
}

/** Writes one outcome to the ledger: the job (status done, verdict as summary), a stage run per side, an event. */
export function recordOutcome(
  ledger: FleetLedger,
  pipeline: string,
  job: ReplayJob,
  o: ReplayOutcome,
  startedAt: number,
  now: number,
): void {
  const { files: _files, ...vars } = job;
  ledger.seedJobs(pipeline, [{ ...vars, files: job.files.map((f) => f.path) }], startedAt);
  const sides = [
    ["gate-before", o.before, o.output?.before],
    ["gate-after", o.after, o.output?.after],
  ] as const;
  sides.forEach(([stage, g, output], i) => {
    const id = ledger.addStageRun({
      pipeline,
      job_id: job.id,
      stage,
      attempt: i + 1,
      run_id: `replay:${job.id}:${stage}`,
      status: "dispatched",
      started_at: startedAt,
    });
    ledger.finishStageRun(
      id,
      {
        status: stageStatus(g, o.verdict),
        summary: o.verdict,
        gate_output: output ?? (g ? null : o.reason),
      },
      now,
    );
  });
  ledger.updateJob(
    pipeline,
    job.id,
    {
      status: o.verdict === "infra_error" ? "failed" : "done",
      last_summary: `${o.verdict}: ${o.reason}`,
    },
    now,
  );
  ledger.event(
    pipeline,
    job.id,
    "replay-verdict",
    { verdict: o.verdict, reason: o.reason, before: o.before, after: o.after, source: o.source },
    now,
  );
}

export interface ReplayRunOptions {
  pipeline: string;
  concurrency: number;
  workRoot?: string;
  /** Replay jobs already in the ledger again instead of skipping them. */
  force?: boolean;
  limit?: number;
  onOutcome?: (o: ReplayOutcome, done: number, total: number) => void;
}

/** Replays every job not yet in the ledger (all of them with `force`), `concurrency` at a time. */
export async function runReplay(
  ledger: FleetLedger,
  jobs: ReplayJob[],
  opts: ReplayRunOptions,
  deps: ReplayDeps = defaultReplayDeps,
): Promise<ReplayOutcome[]> {
  let todo = opts.force ? jobs : jobs.filter((j) => !ledger.job(opts.pipeline, j.id));
  if (opts.force) for (const j of todo) clearJob(ledger, opts.pipeline, j.id);
  if (opts.limit !== undefined) todo = todo.slice(0, opts.limit);
  const workRoot = opts.workRoot ?? mkdtempSync(join(tmpdir(), "openseek-replay-"));
  mkdirSync(workRoot, { recursive: true });
  const outcomes: ReplayOutcome[] = [];
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const job = todo[next++] as ReplayJob;
      const startedAt = deps.now();
      const o = await replayOne(job, workRoot, deps);
      recordOutcome(ledger, opts.pipeline, job, o, startedAt, deps.now());
      outcomes.push(o);
      opts.onOutcome?.(o, outcomes.length, todo.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(opts.concurrency, todo.length)) }, worker),
  );
  if (!opts.workRoot) rmSync(workRoot, { recursive: true, force: true });
  return outcomes;
}

function clearJob(ledger: FleetLedger, pipeline: string, jobId: string): void {
  ledger.db.query("DELETE FROM stage_runs WHERE pipeline = ? AND job_id = ?").run(pipeline, jobId);
  ledger.db.query("DELETE FROM jobs WHERE pipeline = ? AND job_id = ?").run(pipeline, jobId);
}

export function readReplayJobs(path: string): { jobs: ReplayJob[] } | { error: string } {
  try {
    return parseReplayJobs(readFileSync(path, "utf8"));
  } catch (e) {
    return { error: `cannot read ${path}: ${(e as Error).message}` };
  }
}
