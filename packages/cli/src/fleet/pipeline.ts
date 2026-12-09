// Fleet pipeline definition (FLEET.md §8, v1 subset). A pipeline is a .ts /
// .js / .json file whose default export (or JSON body) matches PipelineDef.
// Stages run in order per job; `role: "qa"` stages always get a fresh,
// independent worker; impl stages carry the job's worker session forward.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { COMMAND_RULE_IDS } from "@openseek/session";
import { getProvider, LOCAL_PROVIDER_IDS, loadConfig, providerApiKey, providerApiKeyEnvNames } from "@openseek/provider";
import type { RunPolicy } from "../agent/store.ts";
import { isNativeProvider, nativePolicyProblem, parseNativeModel } from "../agent/native/index.ts";
import { REVIEW_SEVERITIES, type ReviewSeverity } from "../agent/submit-result.ts";
import { snapshotDirProblem } from "./snapshot.ts";

export interface StageDef {
  id: string;
  /** Prompt template. Placeholders: {{job.id}}, {{job.<var>}}, {{stage.id}}, {{prev.summary}}, {{pipeline.name}}, {{batch.*}}. */
  prompt: string;
  /** impl (default; qa with `review`) carries the job's worker; qa always uses a fresh worker. */
  role?: "impl" | "qa";
  /** carry (default for impl) continues the job worker's session; fresh starts a new one. */
  context?: "carry" | "fresh";
  /** Shell command run in the job cwd after the worker reports done; exit 0 = pass. Same placeholders + $FLEET_* env. */
  gate?: string;
  /** Automatic re-attempts (gate failure / worker failure / provider failure) before holding. Default 2. */
  retries?: number;
  /** For qa stages: on QA status=failed, send the report back to the impl worker to redo this stage id, then re-run QA. */
  repair?: string;
  /** Rounds of automatic repair before holding product_fail. Default 1. */
  repairRounds?: number;
  maxSteps?: number;
  timeoutMin?: number;
  /** Timeout for this stage's gate and fingerprint commands (default 15 min). */
  gateTimeoutMin?: number;
  /**
   * Shell command the daemon runs before launching this stage's worker (same placeholders + env as
   * gate). Non-zero exit → hold env_failed: no worker started, no attempt spent. Not on batch stages.
   */
  preflight?: string;
  /** Timeout for the preflight command (default 5 min). */
  preflightTimeoutMin?: number;
  /**
   * Per-stage worker policy layered over pipeline.policy: `sandbox` replaces the pipeline's,
   * rule / command lists are added to it. A stage that drives Chrome wants `browser: true`, not
   * `{ sandbox: "off" }`. A stage with its own policy always starts a fresh worker — a carried
   * thread keeps the policy it was spawned with.
   */
  policy?: RunPolicy;
  /**
   * What the stage writes (FLEET.md §6.1). reports = notes/specs only (runs during a batch freeze);
   * build-inputs = files that go into the build (parked while a batch is frozen); shared = batch only.
   * Default: qa → reports, batch → shared, otherwise build-inputs.
   */
  writes?: StageWrites;
  /**
   * Makes this a batch barrier (FLEET.md §6.2): jobs that reach it wait until a batch opens
   * (min jobs ready, or maxWaitMin elapsed), then ONE fresh integrator worker runs the prompt for
   * the whole batch ({{batch.jobs}}). From open until the batch's jobs leave the following
   * reports/QA stages, every build-inputs stage is frozen (parked).
   */
  batch?: BatchDef;
  /**
   * Batch stages: do the integration with this shell command instead of an integrator worker (use it instead of
   * `prompt`). The daemon runs it in cwd, unsandboxed like a gate, with the placeholders and $FLEET_BATCH_JOBS;
   * `gateTimeoutMin` limits it, and it is run again after a failure (`retries`) or a daemon restart, so it must be
   * safe to repeat. Takes no seat. Exit 0 goes on to the snapshot, gate and fingerprint; failure ends in the usual hold.
   */
  run?: string;
  /** Batch stages: shell command whose trimmed stdout identifies the build; re-checked when each QA passes. */
  fingerprint?: string;
  /**
   * The daemon starts a headless Chrome outside the worker's sandbox for each run of this stage and hands it
   * over as $FLEET_CDP_URL ($FLEET_CHROME_PID); killed when the run ends. Use instead of `policy: {sandbox: "off"}`.
   * Implies a fresh worker. Not allowed on batch stages.
   */
  browser?: boolean;
  /**
   * The only paths under cwd this stage may write: globs relative to cwd, {{job.*}} allowed
   * (e.g. "src/tools/{{job.slug}}/**", "test/{{job.slug}}.test.js"). Enforced for file tools and parsed shell writes;
   * on macOS the sandbox also stops whatever else a shell command writes, so list the caches its tests need too.
   * Not allowed on batch stages. Changing it between stages starts a fresh worker.
   */
  writePaths?: string[];
  /** This stage's model, instead of the pipeline's. Implies a fresh worker. Not allowed on batch stages. */
  provider?: string;
  model?: string;
  /**
   * Makes this a review stage: a fresh QA-role worker, read-only under cwd unless `writePaths` says otherwise, whose
   * submit_result must carry `findings`. Blocking findings go back to the `repair` stage as a repair sheet, up to
   * `repairRounds` (default 2), and each repair gets a new review. Blocking findings left after that hold product_fail.
   * The prompt may not use {{prev.summary}}: a reviewer sees artifacts, not the writer's account of them.
   */
  review?: ReviewDef;
}

export interface ReviewDef {
  /** Severities that send the job back. Default ["wrong", "misleading"]; the rest are recorded only. */
  repairOn?: ReviewSeverity[];
}

export interface BatchDef {
  min?: number;
  max?: number;
  maxWaitMin?: number;
  /**
   * Build in a per-batch snapshot worktree (FLEET.md §15): gate + fingerprint run there, the freeze lifts
   * as soon as they pass, and QA checks the snapshot while the main tree moves on.
   */
  snapshot?: boolean;
  /** Parent of the batch-<id> snapshots. Default <git toplevel>/../.fleet-snapshots/<pipeline>. Must be outside the work tree. */
  snapshotDir?: string;
  /** Gitignored paths (relative to cwd) to symlink from the main tree into each snapshot, e.g. "hosting/node_modules". */
  snapshotLinks?: string[];
  /** Shell command run in the snapshot before it is removed (stop the batch's preview server…). Failures are logged. */
  snapshotTeardown?: string;
  /**
   * With `snapshot`: the paths each job writes, relative to cwd, as templates that use {{job.*}}
   * (e.g. "src/tools/{{job.slug}}", "test/{{job.slug}}.test.js"). The batch then needs no freeze and no drain:
   * jobs still writing keep running, and their paths come into the snapshot from the last good build, not the
   * work tree, so half-written files stay out. Writers must stay inside their own paths.
   */
  ownedPaths?: string[];
}

/** Scheduler load limits (FLEET.md §15, F-4). */
export interface CapacityDef {
  /** Prometheus-style vLLM metrics. Default <endpoint origin>/metrics (osp does not proxy it: set the vLLM port). */
  metricsUrl?: string;
  /** vllm:kv_cache_usage_perc (0–1) at or above this counts as high. Default 0.80. */
  kvHigh?: number;
  /** vllm:num_requests_waiting at or above this counts as high. Default 1. */
  waitingHigh?: number;
  /** High (or low) must last this long before seats move by one. Default 60. */
  sustainS?: number;
}

export type StageWrites = "reports" | "build-inputs" | "shared";

/** Import jobs from a JSON file (e.g. an OB314 manifest). */
export interface JobSource {
  file: string;
  /** Dot path to the array inside the file (default: the file itself, or `.entries`). */
  path?: string;
  /** Field equality filter; an array value means "any of". */
  where?: Record<string, unknown>;
  ids?: string[];
  limit?: number;
  /** Field holding the job id (default "id"). */
  idField?: string;
}

export interface JobDef {
  id: string;
  /** Overrides the pipeline cwd for this job. */
  cwd?: string;
  [key: string]: unknown;
}

export interface PipelineDef {
  name: string;
  cwd: string;
  seats?: number;
  stages: StageDef[];
  jobs: JobDef[];
  /** Extra jobs loaded from a JSON file (appended; ids already in `jobs` are skipped). */
  jobsFrom?: JobSource;
  /**
   * After each closed batch (or each finished job when there are no batch stages) snapshot the
   * whole work tree onto this ref (e.g. "refs/heads/fleet-backup") without touching HEAD, the
   * index or the work tree.
   */
  backupRef?: string;
  /**
   * Carry an impl worker's thread into the next stage only while it is under this many (estimated)
   * tokens; past it the stage starts a fresh worker with a hand-off note. Default 120000.
   */
  maxCarryTokens?: number;
  /** Consecutive env_failed preflights on one stage that pause the fleet until root unpauses. Default 2; 0 = never. */
  envFailPauseAfter?: number;
  /**
   * Hold a job (uncertain) when its worker leaves more than this many new tracked-file deletions in
   * its cwd (git status at dispatch vs at finish; best effort, see FLEET.md §15). Default 20; 0 = off.
   */
  maxDeletes?: number;
  readRoots?: string[];
  writeRoots?: string[];
  /** Model overrides (default: the user's openseek config). */
  provider?: string;
  model?: string;
  /** Worker safety knobs: allowRules (command rule ids to turn off), denyCommands, sandbox. */
  policy?: RunPolicy;
  /** Adaptive seats: lower effective seats while the model server stays loaded. */
  capacity?: CapacityDef;
  /** Defer a dispatch when the context of in-flight runs plus the candidate's would exceed this (one run always allowed). */
  kvBudgetTokens?: number;
  /** Cap on workers across every pipeline (and `fleet reserve` holder) sharing this model endpoint. */
  maxEndpointWorkers?: number;
  /** Registry key for maxEndpointWorkers. Default: the provider base URL from the openseek config, else capacity.metricsUrl. */
  endpoint?: string;
}

export interface LoadedPipeline {
  def: PipelineDef;
  path: string;
  rev: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

function expandHome(p: string, base: string): string {
  const e = p.startsWith("~/") ? `${homedir()}/${p.slice(2)}` : p;
  return isAbsolute(e) ? e : resolve(base, e);
}

/** Validate + normalize. Throws a readable Error listing the first problem. */
export function validatePipeline(raw: unknown, baseDir: string): PipelineDef {
  const d = raw as PipelineDef;
  if (!d || typeof d !== "object") throw new Error("pipeline must be an object");
  if (typeof d.name !== "string" || !NAME_RE.test(d.name)) throw new Error("pipeline.name must match [a-z0-9][a-z0-9_-]{0,39}");
  if (typeof d.cwd !== "string" || !d.cwd) throw new Error("pipeline.cwd is required");
  if (!Array.isArray(d.stages) || d.stages.length === 0) throw new Error("pipeline.stages must be a non-empty array");
  if (d.jobs === undefined && d.jobsFrom) d.jobs = [];
  if (!Array.isArray(d.jobs)) throw new Error("pipeline.jobs must be an array");
  const stageIds = new Set<string>();
  for (const s of d.stages) {
    if (!s || typeof s.id !== "string" || !ID_RE.test(s.id)) throw new Error(`bad stage id: ${JSON.stringify(s?.id)}`);
    if (stageIds.has(s.id)) throw new Error(`duplicate stage id: ${s.id}`);
    stageIds.add(s.id);
    if (s.run !== undefined) {
      if (typeof s.run !== "string" || !s.run.trim()) throw new Error(`stage ${s.id}: run must be a shell command`);
      if (!s.batch) throw new Error(`stage ${s.id}: run is only for batch stages; other stages have a worker`);
      if (s.prompt !== undefined) throw new Error(`stage ${s.id}: use run or prompt, not both`);
    } else if (typeof s.prompt !== "string" || !s.prompt.trim()) throw new Error(`stage ${s.id}: prompt is required`);
    if (s.role && s.role !== "impl" && s.role !== "qa") throw new Error(`stage ${s.id}: role must be impl or qa`);
    if (isNativeProvider(d.provider)) throw new Error(`pipeline provider ${d.provider} is not supported: set provider: "${d.provider}" on the stages that should run on it`);
    if (isNativeProvider(s.provider)) {
      // The policy the stage really runs with (lists are unions, see stagePolicy), not a shallow merge.
      const problem = nativePolicyProblem(nativeTarget(s), stagePolicy(d.policy, s) ?? {});
      if (problem) throw new Error(`stage ${s.id}: ${problem}`);
    }
    checkStageModel(s, d, baseDir);
    checkReview(s);
    if (s.writes && !["reports", "build-inputs", "shared"].includes(s.writes)) throw new Error(`stage ${s.id}: writes must be reports|build-inputs|shared`);
    if (s.batch !== undefined) {
      if (!s.batch || typeof s.batch !== "object") throw new Error(`stage ${s.id}: batch must be an object`);
      if (s.role === "qa") throw new Error(`stage ${s.id}: a batch stage cannot be a qa stage`);
      const { min = 3, max = 8, maxWaitMin = 20 } = s.batch;
      if (!(min >= 1 && max >= min && maxWaitMin >= 0)) throw new Error(`stage ${s.id}: batch needs 1 <= min <= max and maxWaitMin >= 0`);
    } else if (s.writes === "shared") throw new Error(`stage ${s.id}: writes=shared is only allowed on batch stages`);
    if (s.gateTimeoutMin !== undefined && !(typeof s.gateTimeoutMin === "number" && s.gateTimeoutMin > 0)) throw new Error(`stage ${s.id}: gateTimeoutMin must be a positive number`);
    if (s.preflight !== undefined && (typeof s.preflight !== "string" || !s.preflight.trim())) throw new Error(`stage ${s.id}: preflight must be a non-empty command`);
    if (s.preflight && s.batch) throw new Error(`stage ${s.id}: preflight is not supported on batch stages (put it on the QA stage after the batch)`);
    if (s.preflightTimeoutMin !== undefined && !(typeof s.preflightTimeoutMin === "number" && s.preflightTimeoutMin > 0)) throw new Error(`stage ${s.id}: preflightTimeoutMin must be a positive number`);
    if (s.fingerprint && !s.batch) throw new Error(`stage ${s.id}: fingerprint is only allowed on batch stages`);
    if (s.browser !== undefined && typeof s.browser !== "boolean") throw new Error(`stage ${s.id}: browser must be a boolean`);
    if (s.browser && s.batch) throw new Error(`stage ${s.id}: browser is not allowed on batch stages`);
    if (s.batch) checkSnapshot(s.batch, s.id, expandHome(d.cwd, baseDir), baseDir, d.name);
  }
  for (const s of d.stages) {
    if (s.repair && (!stageIds.has(s.repair) || s.repair === s.id)) throw new Error(`stage ${s.id}: repair target '${s.repair}' is not an earlier stage`);
  }
  const jobIds = new Set<string>();
  for (const j of d.jobs) {
    if (!j || typeof j.id !== "string" || !ID_RE.test(j.id)) throw new Error(`bad job id: ${JSON.stringify(j?.id)}`);
    if (jobIds.has(j.id)) throw new Error(`duplicate job id: ${j.id}`);
    jobIds.add(j.id);
  }
  if (d.policy !== undefined) checkPolicy(d.policy, "pipeline.policy");
  for (const s of d.stages) if (s.policy !== undefined) checkPolicy(s.policy, `stage ${s.id}: policy`);
  if (d.maxCarryTokens !== undefined && !(typeof d.maxCarryTokens === "number" && d.maxCarryTokens > 0)) throw new Error("pipeline.maxCarryTokens must be a positive number");
  if (d.maxDeletes !== undefined && !(Number.isInteger(d.maxDeletes) && d.maxDeletes >= 0)) throw new Error("pipeline.maxDeletes must be a non-negative integer");
  if (d.envFailPauseAfter !== undefined && !(Number.isInteger(d.envFailPauseAfter) && d.envFailPauseAfter >= 0)) throw new Error("pipeline.envFailPauseAfter must be a non-negative integer");
  if (d.backupRef !== undefined && (typeof d.backupRef !== "string" || !/^refs\/[A-Za-z0-9._/-]+$/.test(d.backupRef) || d.backupRef.includes(".."))) {
    throw new Error('pipeline.backupRef must look like "refs/heads/fleet-backup"');
  }
  checkCapacity(d);
  // Fleet workers are unattended: deleting / moving / restoring files is off unless the pipeline opts out.
  const allow = d.policy?.allowRules ?? [];
  const enableRules = [...new Set([...(d.policy?.enableRules ?? []), ...(allow.includes("no-delete") ? [] : ["no-delete"])])];
  const imported = d.jobsFrom ? loadJobSource(d.jobsFrom, baseDir).filter((j) => !jobIds.has(j.id)) : [];
  for (const j of imported) {
    if (!ID_RE.test(j.id)) throw new Error(`jobsFrom: bad job id: ${JSON.stringify(j.id)}`);
  }
  for (const s of d.stages) {
    checkOwnedPaths(s, [...d.jobs, ...imported]);
    checkWritePaths(s, [...d.jobs, ...imported]);
  }
  return {
    ...d,
    stages: d.stages.map((s) => ({
      ...s,
      ...(s.run ? { prompt: "" } : {}), // No worker reads it; every later reader can rely on a string.
      ...(s.batch?.snapshotDir ? { batch: { ...s.batch, snapshotDir: expandHome(s.batch.snapshotDir, baseDir) } } : {}),
    })),
    jobs: [...d.jobs, ...imported].map((j) => (j.cwd ? { ...j, cwd: expandHome(j.cwd, baseDir) } : j)),
    policy: { ...(d.policy ?? {}), ...(enableRules.length ? { enableRules } : {}) },
    cwd: expandHome(d.cwd, baseDir),
    seats: Math.max(1, Math.min(32, d.seats ?? 3)),
    readRoots: (d.readRoots ?? []).map((r) => expandHome(r, baseDir)),
    writeRoots: (d.writeRoots ?? []).map((r) => expandHome(r, baseDir)),
  };
}

/** Read jobs from a JSON file per a JobSource. */
export function loadJobSource(src: JobSource, baseDir: string): JobDef[] {
  if (!src || typeof src.file !== "string") throw new Error("jobsFrom.file is required");
  const file = expandHome(src.file, baseDir);
  if (!existsSync(file)) throw new Error(`jobsFrom: ${file} not found`);
  let data: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (src.path) for (const k of src.path.split(".")) data = (data as Record<string, unknown> | null)?.[k];
  else if (!Array.isArray(data) && data && typeof data === "object" && Array.isArray((data as { entries?: unknown }).entries)) data = (data as { entries: unknown[] }).entries;
  if (!Array.isArray(data)) throw new Error(`jobsFrom: ${src.path ?? "(root)"} is not an array`);
  const idField = src.idField ?? "id";
  const ids = src.ids ? new Set(src.ids) : null;
  const out: JobDef[] = [];
  for (const e of data as Array<Record<string, unknown>>) {
    if (!e || typeof e !== "object") continue;
    const id = e[idField];
    if (typeof id !== "string") continue;
    if (ids && !ids.has(id)) continue;
    const ok = Object.entries(src.where ?? {}).every(([k, v]) => (Array.isArray(v) ? v.includes(e[k]) : e[k] === v));
    if (!ok) continue;
    const { cwd: _drop, ...rest } = e;
    out.push({ ...rest, id });
    if (src.limit && out.length >= src.limit) break;
  }
  return out;
}

export async function loadPipeline(path: string): Promise<LoadedPipeline> {
  const abs = resolve(path);
  const text = readFileSync(abs, "utf8");
  const rev = createHash("sha256").update(text).digest("hex").slice(0, 12);
  let raw: unknown;
  if (abs.endsWith(".json")) raw = JSON.parse(text);
  else {
    // Cache-bust so `fleet reload` picks up edits in the same process.
    const mod = (await import(`${abs}?rev=${rev}`)) as { default?: unknown };
    raw = typeof mod.default === "function" ? await (mod.default as () => unknown)() : mod.default;
  }
  return { def: validatePipeline(raw, dirname(abs)), path: abs, rev };
}

export interface TemplateCtx {
  pipeline: string;
  job: JobDef;
  stage: string;
  prevSummary: string;
  batch?: { id: number; jobs: JobDef[]; fingerprint: string | null; snapshot?: string | null };
}

/** Replace {{…}} placeholders; unknown keys render as empty strings. */
export function render(template: string, ctx: TemplateCtx): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
    if (key === "pipeline.name") return ctx.pipeline;
    if (key === "stage.id") return ctx.stage;
    if (key === "prev.summary") return ctx.prevSummary;
    if (key.startsWith("batch.")) {
      const b = ctx.batch;
      if (!b) return "";
      if (key === "batch.id") return String(b.id);
      if (key === "batch.jobs") return b.jobs.map((j) => j.id).join(" ");
      if (key === "batch.size") return String(b.jobs.length);
      if (key === "batch.json") return JSON.stringify(b.jobs);
      if (key === "batch.fingerprint") return b.fingerprint ?? "";
      if (key === "batch.snapshot") return b.snapshot ?? "";
      return "";
    }
    if (key.startsWith("job.")) {
      const v = ctx.job[key.slice(4)];
      return v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    }
    return "";
  });
}

export function stageRole(s: StageDef): "impl" | "qa" {
  return s.role ?? (s.review ? "qa" : "impl");
}

export function freshContext(s: StageDef): boolean {
  return stageRole(s) === "qa" || s.context === "fresh" || s.policy !== undefined || s.browser === true || s.provider !== undefined || s.model !== undefined;
}

/** Runs on another provider, so it takes no KV budget or endpoint slot on the pipeline's server. */
export function offEndpoint(s: StageDef | undefined, d: Pick<PipelineDef, "provider">): boolean {
  return s?.provider !== undefined && s.provider !== d.provider;
}

/** The native provider a stage really runs on ("t3" stages map onto claude/codex/acp); its model is checked later. */
function nativeTarget(s: StageDef): string {
  try {
    return parseNativeModel(s.provider ?? "", s.model).provider;
  } catch {
    return s.provider ?? "";
  }
}

/** A pipeline whose review can never reach its model should not start. */
function checkStageModel(s: StageDef, d: PipelineDef, baseDir: string): void {
  const label = `stage ${s.id}`;
  if (s.model !== undefined && (typeof s.model !== "string" || !s.model)) throw new Error(`${label}: model must be a non-empty string`);
  if (s.provider === undefined) {
    if (s.model !== undefined && s.batch) throw new Error(`${label}: model is not allowed on a batch stage`);
    return;
  }
  if (typeof s.provider !== "string" || !s.provider) throw new Error(`${label}: provider must be a non-empty string`);
  if (s.batch) throw new Error(`${label}: provider is not allowed on a batch stage`);
  if (isNativeProvider(s.provider)) {
    // Native runner: the agent CLI runs on the user's own subscription (see agent/native/runner.ts).
    try {
      parseNativeModel(s.provider, s.model);
    } catch (e) {
      throw new Error(`${label}: ${(e as Error).message}`);
    }
    if (s.browser) throw new Error(`${label}: browser is not supported with provider ${s.provider}`);
    return;
  }
  if (!getProvider(s.provider)) throw new Error(`${label}: unknown provider '${s.provider}'`);
  if (LOCAL_PROVIDER_IDS.has(s.provider) || s.provider === d.provider || providerApiKey(s.provider, process.env)) return;
  if (loadConfig(expandHome(d.cwd, baseDir)).provider === s.provider) return;
  throw new Error(`${label}: provider '${s.provider}' needs an API key: set ${providerApiKeyEnvNames(s.provider).join(" or ") || "its key"} where the daemon runs`);
}

function checkReview(s: StageDef): void {
  if (s.review === undefined) return;
  const label = `stage ${s.id}: review`;
  if (!s.review || typeof s.review !== "object") throw new Error(`${label} must be an object`);
  if (s.batch) throw new Error(`${label} is not allowed on a batch stage`);
  if (s.role === "impl") throw new Error(`${label} needs role qa (the default for a review stage)`);
  if (typeof s.prompt === "string" && /\{\{\s*prev\.summary\s*\}\}/.test(s.prompt)) throw new Error(`${label}: the prompt may not use {{prev.summary}}: a reviewer gets artifacts, not the writer's account of them`);
  const on = s.review.repairOn;
  if (on !== undefined && (!Array.isArray(on) || on.length === 0 || on.some((x) => !REVIEW_SEVERITIES.includes(x)))) throw new Error(`${label}.repairOn must be a non-empty list of ${REVIEW_SEVERITIES.join(", ")}`);
}

function checkSnapshot(b: BatchDef, id: string, cwd: string, baseDir: string, pipeline: string): void {
  const label = `stage ${id}: batch`;
  if (b.snapshot !== undefined && typeof b.snapshot !== "boolean") throw new Error(`${label}.snapshot must be a boolean`);
  if (b.snapshotDir !== undefined) {
    if (typeof b.snapshotDir !== "string" || !b.snapshotDir) throw new Error(`${label}.snapshotDir must be a path`);
  }
  if (b.snapshot) {
    const problem = snapshotDirProblem(b.snapshotDir === undefined ? undefined : expandHome(b.snapshotDir, baseDir), cwd, pipeline);
    if (problem) throw new Error(`${label}.snapshotDir: ${problem}`);
  }
  if (b.snapshotTeardown !== undefined && typeof b.snapshotTeardown !== "string") throw new Error(`${label}.snapshotTeardown must be a shell command`);
  for (const l of b.snapshotLinks ?? []) {
    if (typeof l !== "string" || !l || isAbsolute(l) || l.split("/").includes("..")) throw new Error(`${label}.snapshotLinks: ${JSON.stringify(l)} must be a relative path inside cwd`);
  }
}

function checkWritePaths(s: StageDef, jobs: JobDef[]): void {
  const paths = s.writePaths;
  if (paths === undefined) return;
  const label = `stage ${s.id}: writePaths`;
  if (s.batch) throw new Error(`${label}: not allowed on a batch stage, its integrator edits shared files for the whole batch`);
  if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== "string" || !p)) throw new Error(`${label} must be a non-empty list of paths`);
  for (const p of paths) {
    if (p.includes('"')) throw new Error(`${label}: ${p} must not contain a double quote`);
  }
  for (const j of jobs) jobOwnedPaths(paths, j, "writePaths");
  if (jobs.length === 0) jobOwnedPaths(paths.filter((p) => !p.includes("{{")), { id: "-" }, "writePaths");
}

function checkOwnedPaths(s: StageDef, jobs: JobDef[]): void {
  const owned = s.batch?.ownedPaths;
  if (owned === undefined) return;
  const label = `stage ${s.id}: batch.ownedPaths`;
  if (!s.batch?.snapshot) throw new Error(`${label} needs batch.snapshot: without a snapshot the build runs in the work tree, so writers must drain`);
  if (!Array.isArray(owned) || owned.length === 0) throw new Error(`${label} must be a non-empty list`);
  for (const t of owned) {
    if (typeof t !== "string" || !/\{\{\s*job\.[a-zA-Z0-9_.]+\s*\}\}/.test(t)) throw new Error(`${label}: ${JSON.stringify(t)} must use {{job.*}}, otherwise every job would own it`);
  }
  const seen = new Map<string, string>();
  for (const j of jobs) {
    for (const path of jobOwnedPaths(owned, j)) {
      for (const [other, by] of seen) {
        if (by !== j.id && (other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) {
          throw new Error(`${label}: jobs ${by} and ${j.id} both own ${other === path ? path : `${other} / ${path}`}`);
        }
      }
      seen.set(path, j.id);
    }
  }
}

/** A job's owned paths, relative to cwd. Throws on an empty placeholder: "src/tools/" would claim the whole directory. */
export function jobOwnedPaths(templates: string[], job: JobDef, label = "ownedPaths"): string[] {
  return templates.map((t) => {
    const missing = [...t.matchAll(/\{\{\s*job\.([a-zA-Z0-9_.]+)\s*\}\}/g)].map((m) => m[1] as string).filter((k) => {
      const v = (job as Record<string, unknown>)[k];
      return v === undefined || v === null || v === "";
    });
    if (missing.length) throw new Error(`${label}: job ${job.id} has no ${missing.join(", ")} for ${JSON.stringify(t)}`);
    const path = t
      .replace(/\{\{\s*job\.([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, k: string) => String((job as Record<string, unknown>)[k]))
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!path || isAbsolute(path) || path.split("/").includes("..")) throw new Error(`${label}: job ${job.id}: ${JSON.stringify(path)} must be a relative path inside cwd`);
    return path;
  });
}

function checkCapacity(d: PipelineDef): void {
  const positive = (v: unknown) => typeof v === "number" && v > 0;
  const c = d.capacity;
  if (c !== undefined) {
    if (!c || typeof c !== "object") throw new Error("pipeline.capacity must be an object");
    if (c.metricsUrl !== undefined && !/^https?:\/\//.test(String(c.metricsUrl))) throw new Error("pipeline.capacity.metricsUrl must be an http(s) URL");
    if (c.kvHigh !== undefined && !(positive(c.kvHigh) && c.kvHigh <= 1)) throw new Error("pipeline.capacity.kvHigh must be in (0, 1]");
    if (c.waitingHigh !== undefined && !positive(c.waitingHigh)) throw new Error("pipeline.capacity.waitingHigh must be a positive number");
    if (c.sustainS !== undefined && !positive(c.sustainS)) throw new Error("pipeline.capacity.sustainS must be a positive number");
  }
  if (d.kvBudgetTokens !== undefined && !positive(d.kvBudgetTokens)) throw new Error("pipeline.kvBudgetTokens must be a positive number");
  if (d.maxEndpointWorkers !== undefined && !(Number.isInteger(d.maxEndpointWorkers) && d.maxEndpointWorkers >= 1)) throw new Error("pipeline.maxEndpointWorkers must be a positive integer");
  if (d.endpoint !== undefined && (typeof d.endpoint !== "string" || !d.endpoint)) throw new Error("pipeline.endpoint must be a string");
}

function checkPolicy(p: RunPolicy, label: string): void {
  if (!p || typeof p !== "object") throw new Error(`${label} must be an object`);
  for (const k of ["allowRules", "enableRules"] as const) {
    const bad = (p[k] ?? []).filter((r) => !COMMAND_RULE_IDS.includes(r));
    if (bad.length) throw new Error(`${label}.${k}: unknown rule ${bad.join(", ")} (known: ${COMMAND_RULE_IDS.join(", ")})`);
  }
  if (p.sandbox && !["auto", "require", "off"].includes(p.sandbox)) throw new Error(`${label}.sandbox must be auto|require|off`);
}

/** Effective worker policy for a stage: pipeline policy + the stage's (sandbox replaced, lists unioned). */
export function stagePolicy(pipelinePolicy: RunPolicy | undefined, s: StageDef): RunPolicy | undefined {
  if (!s.policy) return pipelinePolicy;
  const base = pipelinePolicy ?? {};
  const out: RunPolicy = { ...base };
  for (const k of ["allowRules", "enableRules", "denyCommands"] as const) {
    const merged = [...new Set([...(base[k] ?? []), ...(s.policy[k] ?? [])])];
    if (merged.length) out[k] = merged;
  }
  if (s.policy.sandbox) out.sandbox = s.policy.sandbox;
  // A stage that opts out of a default-on rule (allowRules) wins over the pipeline's enableRules.
  if (out.enableRules && s.policy.allowRules?.length) out.enableRules = out.enableRules.filter((r) => !s.policy?.allowRules?.includes(r));
  return out;
}

export function stageWrites(s: StageDef): StageWrites {
  return s.writes ?? (s.batch ? "shared" : stageRole(s) === "qa" ? "reports" : "build-inputs");
}

export function batchCfg(s: StageDef): { min: number; max: number; maxWaitMs: number } {
  return { min: s.batch?.min ?? 3, max: s.batch?.max ?? 8, maxWaitMs: (s.batch?.maxWaitMin ?? 20) * 60_000 };
}
