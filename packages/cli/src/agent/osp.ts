// osp task reporting (AGENT-RUNTIME.md C13). Enabled when OSP_URL (or config
// osp_url) is set, or when the base URL is an osp proxy path (`/c/<tag>/`);
// OSP_URL=off turns it off. Every LLM request of a run carries
// `X-Osp-Execution-Id: openseek:<run_id>` so the proxy attributes calls,
// retries and engine phases to the run; start/end go to POST /_osp/task.
// OSP_EXECUTION_ID replaces that id for one run (a harness that must find the
// run again, e.g. `osp agent-ab`). Fleet sends the deterministic verdict later
// as status "verified", which overrides what the worker reported about itself.
// Reporting never throws and never blocks longer than its timeout.

export interface OspTarget {
  url: string;
  client: string;
  /** Replaces `openseek:<run_id>` for this run. */
  executionId?: string;
}

export type OspTerminal = "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";

const TAG_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const EXECUTION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The id a caller may pin with OSP_EXECUTION_ID; undefined when it is missing or malformed. */
export function validExecutionId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  return id && EXECUTION_ID_RE.test(id) ? id : undefined;
}

/** Resolve the osp proxy root + client tag; null when osp is not configured. */
/** The proxy's root when the base URL goes through an osp client path. */
function proxyRoot(baseURL?: string): string | undefined {
  return baseURL ? /^(https?:\/\/[^/]+)\/c\/[A-Za-z0-9_.-]{1,40}\/v1\/?$/.exec(baseURL)?.[1] : undefined;
}

export function resolveOsp(
  env: Record<string, string | undefined> = process.env,
  baseURL?: string,
): OspTarget | null {
  const raw = env.OSP_URL?.trim() || proxyRoot(baseURL);
  if (!raw || raw === "off") return null;
  const url = raw.replace(/\/+$/, "");
  const fromBase = baseURL ? /\/c\/([A-Za-z0-9_.-]{1,40})\//.exec(`${baseURL}/`)?.[1] : undefined;
  const wanted = env.OSP_CLIENT?.trim() || fromBase || "openseek";
  const pinned = validExecutionId(env.OSP_EXECUTION_ID);
  return { url, client: TAG_RE.test(wanted) ? wanted : "openseek", ...(pinned ? { executionId: pinned } : {}) };
}

export function executionId(runId: string, target?: OspTarget | null): string {
  return target?.executionId ?? `openseek:${runId}`;
}

/** A run's execution id from its stored env, for code that is not that run's worker. */
export function runExecutionId(runId: string, env: Record<string, string | undefined>): string {
  return validExecutionId(env.OSP_EXECUTION_ID) ?? `openseek:${runId}`;
}

export function ospHeaders(runId: string, target?: OspTarget | null): Record<string, string> {
  return { "X-Osp-Execution-Id": executionId(runId, target) };
}

function label(name: string | null | undefined): string | undefined {
  if (!name) return undefined;
  const clean = name.replace(/[^A-Za-z0-9_.:-]/g, "-").slice(0, 64);
  return clean.length > 0 ? clean : undefined;
}

export async function reportTask(
  target: OspTarget | null,
  runId: string,
  status: "running" | OspTerminal,
  extra: { name?: string | null; outcome?: string; durationMs?: number } = {},
  fetchFn: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<boolean> {
  if (!target) return false;
  const body: Record<string, unknown> = {
    execution_id: executionId(runId, target),
    client: target.client,
    status,
  };
  const name = label(extra.name);
  if (name) body.name = name;
  if (status !== "running") {
    body.task_outcome = extra.outcome ?? "unknown";
    if (extra.durationMs !== undefined) body.duration_ms = Math.max(0, extra.durationMs);
  }
  return postTask(target, body, fetchFn, timeoutMs);
}

async function postTask(target: OspTarget, body: Record<string, unknown>, fetchFn: typeof fetch, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetchFn(`${target.url}/_osp/task`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status === 202 || res.ok;
  } catch {
    return false;
  }
}

export type OspVerifierStatus = "passed" | "gate_failed" | "product_fail" | "policy_blocked" | "delete_blocked" | "env_failed" | "unverified";

/** What was checked after the worker finished. Absent fields are not sent; osp keeps what it already has for them. */
export interface OspVerification {
  outcome: "success" | "failure" | "partial" | "unknown";
  verifierStatus: OspVerifierStatus;
  gateExitCode?: number;
  policyDenyCount?: number;
  pathDenyCount?: number;
  commandDenyCount?: number;
  reviewWrongCount?: number;
  reviewMisleadingCount?: number;
  reviewMinorCount?: number;
  repairRound?: number;
  /** The execution this round repairs, as osp knows it: it may have been pinned. */
  repairedFromExecutionId?: string;
}

/** POST the verdict as status "verified". A run may get several; the last one stands. */
export async function reportTaskVerification(
  target: OspTarget | null,
  runId: string,
  v: OspVerification,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<boolean> {
  if (!target) return false;
  const fields: Record<string, unknown> = {
    execution_id: executionId(runId, target),
    client: target.client,
    status: "verified",
    task_outcome: v.outcome,
    verifier_status: v.verifierStatus,
    gate_exit_code: v.gateExitCode,
    policy_deny_count: v.policyDenyCount,
    path_deny_count: v.pathDenyCount,
    command_deny_count: v.commandDenyCount,
    review_wrong_count: v.reviewWrongCount,
    review_misleading_count: v.reviewMisleadingCount,
    review_minor_count: v.reviewMinorCount,
    repair_round: v.repairRound,
    repaired_from_execution_id: v.repairedFromExecutionId,
  };
  const body = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return postTask(target, body, fetchFn, timeoutMs);
}
