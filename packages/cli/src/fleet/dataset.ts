// `openseek fleet dataset` (FLEET.md F-11): training data from what a fleet already recorded. The gate, the policies
// and the reviewer labelled every run deterministically, so positives and negatives need no judge.
//   sft   finished work nothing rejected, as whole conversations
//   dpo   turn_policy_repair (a refused turn vs the turn that fixed it) and stage_attempt_repair (a failed attempt vs the
//         attempt that passed, same stage prompt)
//   grpo  each (job, stage): its prompt, gate command, and the reward of every attempt
// A job's rows are all on one side of the split, decided by its id alone, wherever it ran.
// Runs whose stored messages were compacted are left out: the stored context is not what the model saw when it answered.

import type { Database } from "bun:sqlite";
import type { OpenSeekMessage } from "@openseek/provider";
import { CLEARED_TOOL_RESULT_MARKER } from "@openseek/session";
import { CLEARED_PREFIX } from "../agent/context.ts";
import { runExecutionId } from "../agent/osp.ts";
import type { AgentStore, RunRow } from "../agent/store.ts";
import { runEnv } from "../agent/store.ts";
import { NUDGE } from "../agent/submit-result.ts";
import { basePrompt, dispatchStarts, endAtSubmit, type ReasoningLookup, redactRow, toolCallsOf, toWireAll, type WireMessage } from "./dataset-messages.ts";
import { callsOnly, type DenyEvent, turnPolicyPairs } from "./dataset-pairs.ts";
import { median, REWARD_WEIGHTS, reward, type RewardInput } from "./dataset-reward.ts";
import { contentLookup, type Side, splitOf } from "./dataset-sources.ts";
import type { FleetLedger, JobRow, StageRunRow } from "./ledger.ts";
import { render } from "./pipeline.ts";
import { countPolicyDenies } from "./verification.ts";

export type DatasetFormat = "sft" | "dpo" | "grpo";
type Row = Record<string, unknown>;
type Counts = Record<string, number>;

export { gateCommands, openContentDb, resolvePipelines, type Side, splitOf } from "./dataset-sources.ts";

interface RunFacts {
  row: RunRow;
  messages: OpenSeekMessage[];
  denies: Array<DenyEvent & { ts: number }>;
  pathDenies: number;
  commandDenies: number;
  compacted: boolean;
  nudged: boolean;
  submitted: boolean;
  invalidArgs: boolean;
  turns: number;
  lookup: ReasoningLookup | undefined;
}

export interface DatasetInput {
  ledger: FleetLedger;
  agents: AgentStore;
  pipelines: string[];
  seed: string;
  holdoutRatio: number;
  gates?: Map<string, Map<string, string>>;
  content?: Database;
  notes?: string[];
}

export interface DatasetManifest {
  pipelines: string[];
  seed: string;
  holdout_ratio: number;
  jobs: Record<Side, number>;
  rows: Record<string, Record<Side, number>>;
  skipped: Record<string, Counts>;
  sft_models: Counts;
  grpo_rows_without_snapshot: number;
  grpo_rows_without_gate_cmd: number;
  redactions: number;
  reward_weights: typeof REWARD_WEIGHTS;
  median_turns: Record<string, number>;
  thresholds: Array<{ name: string; required: number; actual: number; met: boolean }>;
  notes: string[];
}

export interface DatasetBuild {
  rows: Record<DatasetFormat, Record<Side, Row[]>>;
  manifest: DatasetManifest;
}

function bump(c: Counts, key: string, by = 1): void {
  c[key] = (c[key] ?? 0) + by;
}

const FAILED_OR_NOT_MEASURED = /^(rate_limit|provider|network):|^timeout:(?! run budget)/;

/** Builds every row in memory: a fleet's whole history is a few hundred runs. */
export function buildDataset(input: DatasetInput): DatasetBuild {
  const { ledger, agents, pipelines, seed, holdoutRatio, gates, content } = input;
  const facts = new Map<string, RunFacts | null>();
  const factsOf = (runId: string): RunFacts | null => {
    if (facts.has(runId)) return facts.get(runId) ?? null;
    const row = agents.getRun(runId);
    let f: RunFacts | null = null;
    if (row?.messages_json) {
      const messages = JSON.parse(row.messages_json) as OpenSeekMessage[];
      const counts = countPolicyDenies(agents, runId);
      const events = agents.db.query("SELECT seq, ts, kind, data_json FROM events WHERE run_id = ? AND kind IN ('policy-deny', 'compact') ORDER BY seq").all(runId) as Array<{ seq: number; ts: number; kind: string; data_json: string }>;
      const denies = events.filter((e) => e.kind === "policy-deny").map((e) => ({ seq: e.seq, ts: e.ts, ...(JSON.parse(e.data_json) as Omit<DenyEvent, "seq">) }));
      const stored = row.messages_json;
      const assistants = messages.filter((m) => m.role === "assistant");
      const calls = assistants.flatMap(toolCallsOf);
      let submittedResult = true;
      try {
        submittedResult = (JSON.parse(row.result_json ?? "{}") as { submitted?: unknown }).submitted !== false;
      } catch {
        submittedResult = false;
      }
      f = {
        row,
        messages,
        denies,
        pathDenies: counts.path,
        commandDenies: counts.command,
        compacted: events.some((e) => e.kind === "compact") || stored.includes(CLEARED_TOOL_RESULT_MARKER) || stored.includes(CLEARED_PREFIX),
        nudged: messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text === NUDGE)),
        submitted: submittedResult && calls.some((c) => c.function.name === "submit_result"),
        invalidArgs: calls.some((c) => c.function.arguments.includes('"_invalid_arguments"')),
        turns: assistants.length,
        lookup: contentLookup(content, runExecutionId(runId, runEnv(row)), messages),
      };
    }
    facts.set(runId, f);
    return f;
  };

  // One job id can run in several pipelines; history is kept per pipeline, the split is by id alone.
  const jobs: JobRow[] = pipelines.flatMap((p) => ledger.jobs(p));
  const history = new Map<string, StageRunRow[]>();
  const keyOf = (pipeline: string, jobId: string) => `${pipeline}\0${jobId}`;
  for (const j of jobs) history.set(keyOf(j.pipeline, j.job_id), ledger.stageRuns(j.pipeline, j.job_id));
  const allRuns = [...history.values()].flat();
  const runsById = new Map<string, StageRunRow[]>();
  for (const sr of allRuns) runsById.set(sr.run_id, [...(runsById.get(sr.run_id) ?? []), sr]);
  // A rerun may sit in another pipeline of the group (ob314-conv → ob314-repair).
  const byJobStage = new Map<string, StageRunRow[]>();
  for (const sr of [...allRuns].sort((a, b) => a.id - b.id)) byJobStage.set(`${sr.job_id}\0${sr.stage}`, [...(byJobStage.get(`${sr.job_id}\0${sr.stage}`) ?? []), sr]);
  const attemptsOf = (sr: StageRunRow) => byJobStage.get(`${sr.job_id}\0${sr.stage}`) ?? [];
  const byJob = new Map<string, StageRunRow[]>();
  for (const attempts of byJobStage.values()) for (const sr of attempts) byJob.set(sr.job_id, [...(byJob.get(sr.job_id) ?? []), sr]);
  for (const runs of byJob.values()) runs.sort((a, b) => a.id - b.id);
  /** Root rejected the job, in any pipeline of the group, after this run started. */
  const rootRejected = (sr: StageRunRow) => jobs.some((j) => j.job_id === sr.job_id && j.status === "failed" && j.updated_at >= sr.started_at);

  const fleetEvents = pipelines.flatMap(
    (p) => ledger.db.query("SELECT pipeline, job_id, ts, kind, data_json FROM fleet_events WHERE pipeline = ? AND kind IN ('review-findings', 'repair', 'backup', 'dispatch') ORDER BY id").all(p) as Array<{ pipeline: string; job_id: string | null; ts: number; kind: string; data_json: string }>,
  );

  const sideOf = (jobId: string) => splitOf(seed, jobId, holdoutRatio);
  const rows: DatasetBuild["rows"] = { sft: { train: [], holdout: [] }, dpo: { train: [], holdout: [] }, grpo: { train: [], holdout: [] } };
  const skipped = { sft: {} as Counts, dpo_turn: {} as Counts, dpo_stage: {} as Counts, grpo: {} as Counts };
  const sftModels: Counts = {};
  let redactions = 0;
  const push = (format: DatasetFormat, jobId: string, row: Row) => rows[format][sideOf(jobId)].push(redactRow(row, (n) => (redactions += n)));

  /** In any pipeline of the group: superseded by a later attempt at its stage, or a later stage's rejection that no later pass cleared. */
  const rejectedLater = (sr: StageRunRow): boolean => {
    if (attemptsOf(sr).some((x) => x.id > sr.id && x.run_id !== sr.run_id)) return true;
    const later = (byJob.get(sr.job_id) ?? []).filter((x) => x.id > sr.id);
    return later.some((x) => x.status === "product_fail" && x.stage !== sr.stage && !later.some((y) => y.id > x.id && y.stage === x.stage && y.status === "passed"));
  };

  /** Why a stage run is not finished work the model should learn from; null when it is. */
  const notGolden = (sr: StageRunRow): string | null => {
    if (sr.status !== "passed") return "not_passed";
    if (rootRejected(sr)) return "job_rejected";
    if (rejectedLater(sr)) return "downstream_rejected";
    const f = factsOf(sr.run_id);
    if (!f) return "no_messages";
    if (f.compacted) return "compacted";
    if (f.pathDenies > 0) return "path_deny";
    if (f.nudged) return "nudged";
    if (!f.submitted) return "no_submit";
    if (f.invalidArgs) return "invalid_tool_args";
    return null;
  };

  const roles = new Map<string, string>();
  for (const e of fleetEvents) {
    if (e.kind !== "dispatch") continue;
    const d = JSON.parse(e.data_json) as { stage?: string; run?: string; role?: string };
    if (d.role) roles.set(`${d.run}\0${d.stage}`, d.role);
  }
  /** The run a review judged: the event says, and in older ledgers it is the last writing stage before the reviewer. */
  const reviewedRun = (pipeline: string, jobId: string, d: { reviewed?: string | null; run?: string }): string | null => {
    if (d.reviewed) return d.reviewed;
    const runs = history.get(keyOf(pipeline, jobId)) ?? [];
    const reviewer = runs.find((x) => x.run_id === d.run);
    if (!reviewer) return null;
    return runs.filter((x) => x.id < reviewer.id && roles.get(`${x.run_id}\0${x.stage}`) !== "qa").at(-1)?.run_id ?? null;
  };
  const reviews = fleetEvents.flatMap((e) => {
    if (e.kind !== "review-findings" || !e.job_id) return [];
    const d = JSON.parse(e.data_json) as { reviewed?: string | null; run?: string; blocking?: number };
    return [{ ts: e.ts, run: reviewedRun(e.pipeline, e.job_id, d), blocking: d.blocking ?? 0 }];
  });
  /** Findings count against the run that wrote the work: not an upstream stage, and not the reviewer who found them. */
  const reviewBlocking = (sr: StageRunRow): number => {
    const next = attemptsOf(sr).find((x) => x.id > sr.id);
    return reviews.filter((r) => r.run === sr.run_id && r.ts >= sr.started_at && (!next || r.ts < next.started_at)).at(-1)?.blocking ?? 0;
  };
  const gatePassed = (sr: StageRunRow): boolean | null => (sr.gate_output === null ? (sr.status === "gate_failed" ? false : null) : sr.status !== "gate_failed");
  const promptOf = (f: RunFacts): OpenSeekMessage[] => {
    const first = f.messages.findIndex((m) => m.role === "assistant");
    return first < 0 ? f.messages : f.messages.slice(0, first);
  };
  const chainOf = (f: RunFacts): OpenSeekMessage[] => {
    const first = f.messages.findIndex((m) => m.role === "assistant");
    return first < 0 ? [] : f.messages.slice(first);
  };
  /** The first dispatch's answer alone: a carried thread goes on with the gate's note and what came after. */
  const firstAttemptChain = (f: RunFacts): OpenSeekMessage[] => {
    const chain = chainOf(f);
    const next = chain.findIndex((m) => m.role === "user" && !m.content.some((b) => b.type === "text" && b.text === NUDGE));
    return next < 0 ? chain : chain.slice(0, next);
  };

  // ---------------------------------------------------------------- sft
  let sftZeroDenyTrain = 0;
  let sftTrainTurns = 0;
  for (const sr of allRuns) {
    const why = notGolden(sr);
    const thread = runsById.get(sr.run_id) ?? [];
    if (!why && thread.at(-1)?.id !== sr.id) {
      bump(skipped.sft, "same_thread_as_later_stage");
      continue;
    }
    if (!why && thread.some((x) => notGolden(x) !== null)) {
      bump(skipped.sft, "thread_has_failed_stage");
      continue;
    }
    if (why) {
      bump(skipped.sft, why);
      continue;
    }
    const f = factsOf(sr.run_id) as RunFacts;
    const firstPass = !attemptsOf(sr).some((x) => x.id < sr.id);
    push("sft", sr.job_id, {
      id: `${sr.pipeline}:${sr.job_id}:${sr.stage}:${sr.run_id}`,
      pipeline: sr.pipeline,
      job_id: sr.job_id,
      stage: sr.stage,
      model: f.row.model,
      messages: endAtSubmit(toWireAll(f.messages, f.lookup)),
      metadata: { turns: f.turns, tokens_in: f.row.tokens_in, tokens_out: f.row.tokens_out, model_wait_ms: f.row.model_wait_ms, gate_passed: gatePassed(sr), review_blocking: reviewBlocking(sr), first_pass: firstPass, path_deny_count: f.pathDenies, command_deny_count: f.commandDenies },
    });
    bump(sftModels, f.row.model ?? "unknown");
    if (sideOf(sr.job_id) === "train" && f.commandDenies === 0) {
      sftZeroDenyTrain += 1;
      sftTrainTurns += f.turns;
    }
  }

  // ---------------------------------------------------------------- dpo: turn_policy_repair
  let turnPairsPathTrain = 0;
  for (const [runId, thread] of runsById) {
    const f = factsOf(runId);
    const sr = thread.at(-1) as StageRunRow;
    if (!f) continue;
    if (f.denies.length === 0) continue;
    if (f.compacted) {
      bump(skipped.dpo_turn, "compacted", f.denies.length);
      continue;
    }
    const { pairs, skipped: why } = turnPolicyPairs(f.messages, f.denies);
    for (const [k, n] of Object.entries(why)) bump(skipped.dpo_turn, k, n);
    const starts = dispatchStarts(f.messages, thread.length);
    for (const pair of pairs) {
      const dispatch = starts ? starts.filter((at) => at <= pair.rejectedIndex).length - 1 : -1;
      const [rejected] = toWireAll([f.messages[pair.rejectedIndex] as OpenSeekMessage]);
      const [chosen] = toWireAll([f.messages[pair.chosenIndex] as OpenSeekMessage]);
      push("dpo", sr.job_id, {
        id: `dpo:turn_policy:${runId}:seq${pair.seq}`,
        pair_kind: "turn_policy_repair",
        pipeline: sr.pipeline,
        job_id: sr.job_id,
        stage: (thread[dispatch] ?? sr).stage,
        deny_rule: pair.rule,
        deny_tool: pair.tool,
        deny_message: pair.message,
        prompt: toWireAll(f.messages.slice(0, pair.rejectedIndex), f.lookup),
        chosen: [callsOnly(chosen as WireMessage)],
        rejected: [callsOnly(rejected as WireMessage)],
      });
      if (pair.rule === "path-policy" && sideOf(sr.job_id) === "train") turnPairsPathTrain += 1;
    }
  }

  // ---------------------------------------------------------------- dpo: stage_attempt_repair
  let stagePairsTrain = 0;
  const stagePairIds = new Set<string>();
  const stagePair = (failed: StageRunRow, chosen: StageRunRow | undefined, failKind: string) => {
    if (!chosen) return bump(skipped.dpo_stage, "no_later_pass");
    if (failed.run_id === chosen.run_id) return bump(skipped.dpo_stage, "same_thread");
    const bad = factsOf(failed.run_id);
    const good = factsOf(chosen.run_id);
    if (!bad || !good) return bump(skipped.dpo_stage, "no_messages");
    if (bad.compacted) return bump(skipped.dpo_stage, "rejected_compacted");
    // Later attempts on a thread answer the gate's note, not the stage prompt: only the first has a rejected chain.
    if (runsById.get(failed.run_id)?.[0]?.id !== failed.id) return bump(skipped.dpo_stage, "rejected_not_first_on_thread");
    const goodWhy = notGolden(chosen);
    if (goodWhy) return bump(skipped.dpo_stage, `chosen_${goodWhy}`);
    // A carried thread holds earlier attempts, gate notes and other stages: it is not one clean answer.
    if ((runsById.get(chosen.run_id) ?? []).length > 1) return bump(skipped.dpo_stage, "chosen_carried_thread");
    if (basePrompt(bad.row.prompt) !== basePrompt(good.row.prompt)) return bump(skipped.dpo_stage, "prompt_mismatch");
    const id = `dpo:stage_attempt:${failed.run_id}:${chosen.run_id}`;
    if (stagePairIds.has(id)) return bump(skipped.dpo_stage, "duplicate_pair");
    stagePairIds.add(id);
    push("dpo", failed.job_id, {
      id,
      pair_kind: "stage_attempt_repair",
      pipeline: failed.pipeline,
      chosen_pipeline: chosen.pipeline,
      job_id: failed.job_id,
      stage: failed.stage,
      fail_kind: failKind,
      prompt: toWireAll(promptOf(bad), bad.lookup),
      chosen: endAtSubmit(toWireAll(chainOf(good), good.lookup)),
      rejected: endAtSubmit(toWireAll(firstAttemptChain(bad), bad.lookup)),
    });
    if (sideOf(failed.job_id) === "train") stagePairsTrain += 1;
  };
  for (const attempts of byJobStage.values()) {
    for (const sr of attempts) {
      const noSubmit = sr.status === "passed" && factsOf(sr.run_id)?.submitted === false;
      if (sr.status !== "gate_failed" && !noSubmit) continue;
      stagePair(sr, attempts.find((x) => x.id > sr.id && x.status === "passed"), noSubmit ? "no-submit" : sr.status);
    }
  }
  // A QA or review rejection is the writer's failure: the QA run did its job, so the pair is writer vs repaired writer.
  for (const e of fleetEvents) {
    if (e.kind !== "repair" || !e.job_id) continue;
    const to = (JSON.parse(e.data_json) as { to?: string }).to;
    const attempts = (history.get(keyOf(e.pipeline, e.job_id)) ?? []).filter((x) => x.stage === to);
    const before = attempts.filter((x) => x.started_at <= e.ts).at(-1);
    if (!before) {
      bump(skipped.dpo_stage, "no_writer_before_repair");
      continue;
    }
    stagePair(before, attempts.find((x) => x.started_at > e.ts && x.status === "passed"), "product_fail");
  }

  // ---------------------------------------------------------------- grpo
  interface Trajectory {
    /** The thread's last attempt at the stage. */
    sr: StageRunRow;
    first: StageRunRow;
    attempts: number;
    f: RunFacts;
    input: RewardInput;
  }
  const groups = new Map<string, Trajectory[]>();
  // One trajectory per (thread, stage). Gate retries carry the thread, so the last attempt is its result, and its
  // cost is every attempt at this stage: not the turns other stages spent on the same thread.
  for (const [runId, thread] of runsById) {
    for (const stage of new Set(thread.map((x) => x.stage))) {
      const here = thread.filter((x) => x.stage === stage);
      const measured = here.filter((x) => x.status !== "dispatched" && x.status !== "cancelled");
      for (const x of here) if (!measured.includes(x)) bump(skipped.grpo, `attempt_${x.status}`);
      const final = measured.at(-1);
      if (!final) continue;
      const f = factsOf(runId);
      if (!f) {
        bump(skipped.grpo, "thread_no_messages");
        continue;
      }
      if (final.status === "failed" && FAILED_OR_NOT_MEASURED.test(f.row.error ?? "")) {
        bump(skipped.grpo, "thread_provider_failure");
        continue;
      }
      if (thread[0]?.stage !== stage) {
        bump(skipped.grpo, "thread_continues_other_stage");
        continue;
      }
      const starts = thread.length > 1 ? dispatchStarts(f.messages, thread.length) : [0];
      if (!starts) {
        bump(skipped.grpo, "thread_not_segmented");
        continue;
      }
      let turns = 0;
      let pathDenies = 0;
      let commandDenies = 0;
      let finalSubmitted = false;
      for (const x of measured) {
        const i = thread.indexOf(x);
        const part = f.messages.slice(starts[i] ?? 0, starts[i + 1] ?? f.messages.length).filter((m) => m.role === "assistant");
        turns += part.length;
        if (x === final) finalSubmitted = part.flatMap(toolCallsOf).some((c) => c.function.name === "submit_result");
        const until = thread[i + 1]?.started_at ?? Number.POSITIVE_INFINITY;
        const denies = thread.length === 1 ? f.denies : f.denies.filter((d) => d.ts >= x.started_at && d.ts < until);
        pathDenies += denies.filter((d) => d.rule === undefined).length;
        commandDenies += denies.filter((d) => d.rule !== undefined).length;
      }
      const lastOnThread = final.id === thread.at(-1)?.id;
      const input: RewardInput = { gatePassed: gatePassed(final) === true, reviewBlocking: reviewBlocking(final), submitted: finalSubmitted && (!lastOnThread || f.submitted), pathDenies, commandDenies, turns };
      const key = `${final.pipeline}\0${final.job_id}\0${stage}`;
      groups.set(key, [...(groups.get(key) ?? []), { sr: final, first: measured[0] as StageRunRow, attempts: measured.length, f, input }]);
    }
  }
  // Medians from the train side only: a holdout run must not move a train reward.
  const trainTurns = new Map<string, number[]>();
  for (const ts of groups.values()) {
    for (const t of ts) if (sideOf(t.sr.job_id) === "train") trainTurns.set(t.sr.stage, [...(trainTurns.get(t.sr.stage) ?? []), t.input.turns]);
  }
  const medianByStage = new Map([...trainTurns].map(([stage, xs]) => [stage, median(xs)]));
  const overallMedian = median([...trainTurns.values()].flat());
  const jobVars = new Map(jobs.map((j) => [keyOf(j.pipeline, j.job_id), j.vars_json]));
  const backups = fleetEvents.filter((e) => e.kind === "backup");
  for (const ts of groups.values()) {
    ts.sort((a, b) => a.first.id - b.first.id);
    const first = ts[0] as Trajectory;
    const { pipeline, job_id: jobId, stage } = first.sr;
    const medianTurns = medianByStage.get(stage) ?? overallMedian;
    const gate = gates?.get(pipeline)?.get(stage);
    let gateCmd: string | null = null;
    if (gate) {
      try {
        gateCmd = render(gate, { pipeline, stage, prevSummary: "", job: JSON.parse(jobVars.get(keyOf(pipeline, jobId)) ?? "{}") });
      } catch {
        gateCmd = null;
      }
    }
    const backup = backups.filter((b) => b.pipeline === pipeline && b.ts <= first.first.started_at).at(-1);
    push("grpo", jobId, {
      id: `grpo:${pipeline}:${jobId}:${stage}`,
      pipeline,
      job_id: jobId,
      stage,
      prompt: toWireAll(promptOf(first.f)),
      cwd: first.f.row.cwd,
      snapshot_ref: backup ? JSON.parse(backup.data_json) : null,
      gate_cmd: gateCmd,
      reward_weights: REWARD_WEIGHTS,
      median_turns: medianTurns,
      trajectories: ts.map((t) => ({
        run_id: t.sr.run_id,
        status: t.sr.status,
        attempts: t.attempts,
        gate_passed: t.input.gatePassed,
        review_blocking: t.input.reviewBlocking,
        submitted: t.input.submitted,
        path_deny_count: t.input.pathDenies,
        command_deny_count: t.input.commandDenies,
        turns: t.input.turns,
        reward: reward(t.input, medianTurns),
      })),
    });
  }

  const jobIds = new Set(jobs.map((j) => j.job_id));
  const sideCount = (side: Side) => [...jobIds].filter((id) => sideOf(id) === side).length;
  const holdoutJobs = sideCount("holdout");
  const threshold = (name: string, required: number, actual: number) => ({ name, required, actual, met: actual >= required });
  const manifest: DatasetManifest = {
    pipelines,
    seed,
    holdout_ratio: holdoutRatio,
    jobs: { train: sideCount("train"), holdout: holdoutJobs },
    rows: Object.fromEntries((["sft", "dpo", "grpo"] as const).map((k) => [k, { train: rows[k].train.length, holdout: rows[k].holdout.length }])),
    skipped,
    sft_models: sftModels,
    grpo_rows_without_snapshot: [...rows.grpo.train, ...rows.grpo.holdout].filter((r) => r.snapshot_ref === null).length,
    grpo_rows_without_gate_cmd: [...rows.grpo.train, ...rows.grpo.holdout].filter((r) => r.gate_cmd === null).length,
    redactions,
    reward_weights: REWARD_WEIGHTS,
    median_turns: Object.fromEntries(medianByStage),
    // Spec §4.3. The SFT lines count train rows with no policy denial of any kind, as that section asks.
    thresholds: [
      threshold("sft train trajectories, 0 policy denies", 400, sftZeroDenyTrain),
      threshold("sft train assistant turns", 1500, sftTrainTurns),
      threshold("dpo train turn_policy_repair (path policy)", 200, turnPairsPathTrain),
      threshold("dpo train stage_attempt_repair", 80, stagePairsTrain),
      threshold("holdout jobs", 80, holdoutJobs),
    ],
    notes: input.notes ?? [],
  };
  return { rows, manifest };
}
