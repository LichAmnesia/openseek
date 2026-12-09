// Model-server load limits (FLEET.md §15, F-4). Worker count is a poor proxy for
// what vLLM can hold, and seats only see one fleet. Three independent limits:
//  - adaptive seats: effective seats follow /metrics (waiting queue, KV usage);
//  - context admission: kvBudgetTokens caps the summed context of in-flight runs;
//  - endpoint cap: maxEndpointWorkers is shared across pipelines through the ledger
//    DB, and non-Fleet schedulers join with `fleet reserve`.

import type { Database } from "bun:sqlite";
import type { AgentStore, RunRow } from "../agent/store.ts";
import type { FleetLedger } from "./ledger.ts";
import { type CapacityDef, offEndpoint, type PipelineDef } from "./pipeline.ts";

export const KV_HIGH = 0.8;
export const WAITING_HIGH = 1;
export const SUSTAIN_S = 60;
const MAX_POLL_MS = 15_000;
/** Tracked so shutdown waits for its ledger writes, but it is no pending work: finished() ignores it. */
export const CAPACITY_POLL_KEY = "~capacity-poll";
/** A fleet's own row outlives a few missed ticks, not a dead daemon. */
export const HEARTBEAT_TTL_MS = 60_000;
/** System prompt + tools + the first reads of a new worker. */
const FRESH_BASE_TOKENS = 8_000;

export interface Metrics {
  waiting: number;
  running: number;
  /** 0–1; null when the server does not export a KV gauge. */
  kv: number | null;
}

export type MetricsFetcher = (url: string) => Promise<string>;

export const fetchMetrics: MetricsFetcher = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};

/** Parse a Prometheus text exposition. Queues sum over engines; KV takes the fullest. Null if it is not vLLM metrics. */
export function parseMetrics(text: string): Metrics | null {
  let waiting: number | null = null;
  let running: number | null = null;
  let kv: number | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) continue;
    const m = /^(vllm:[a-z_]+)(?:\{[^}]*\})?\s+(\S+)/.exec(line);
    if (!m) continue;
    const v = Number(m[2]);
    if (!Number.isFinite(v)) continue;
    if (m[1] === "vllm:num_requests_waiting") waiting = (waiting ?? 0) + v;
    else if (m[1] === "vllm:num_requests_running") running = (running ?? 0) + v;
    else if (m[1] === "vllm:kv_cache_usage_perc" || m[1] === "vllm:gpu_cache_usage_perc") kv = Math.max(kv ?? 0, v);
  }
  if (waiting === null && running === null && kv === null) return null;
  return { waiting: waiting ?? 0, running: running ?? 0, kv };
}

export type SeatsAdjust = { from: number; to: number; configured: number; reason: string };

/** Effective seats = configured − reduction. No metrics, no opinion: a failed poll leaves seats where they are. */
export class SeatGovernor {
  private reduction = 0;
  private highSince: number | null = null;
  private lowSince: number | null = null;
  last: Metrics | null = null;
  lastAt: number | null = null;
  failing = false;

  seats(configured: number): number {
    return Math.max(1, configured - this.reduction);
  }

  observe(m: Metrics, cfg: CapacityDef, configured: number, now: number): SeatsAdjust | null {
    this.last = m;
    this.lastAt = now;
    this.failing = false;
    this.reduction = Math.min(this.reduction, configured - 1); // configured may have shrunk on reload
    const sustainMs = (cfg.sustainS ?? SUSTAIN_S) * 1000;
    const kvHigh = cfg.kvHigh ?? KV_HIGH;
    const waitingHigh = cfg.waitingHigh ?? WAITING_HIGH;
    const high = (m.kv ?? 0) >= kvHigh || m.waiting >= waitingHigh;
    const from = this.seats(configured);
    const reason = `kv=${m.kv === null ? "?" : m.kv.toFixed(2)} waiting=${m.waiting} running=${m.running}`;
    if (high) {
      this.lowSince = null;
      this.highSince ??= now;
      if (now - this.highSince >= sustainMs && from > 1) {
        this.reduction = configured - (from - 1);
        this.highSince = now;
        return { from, to: from - 1, configured, reason };
      }
      return null;
    }
    this.highSince = null;
    this.lowSince ??= now;
    if (this.reduction > 0 && now - this.lowSince >= sustainMs) {
      this.reduction -= 1;
      this.lowSince = now;
      return { from, to: this.seats(configured), configured, reason };
    }
    return null;
  }

  /** A gap in the data breaks any streak: "sustained" must mean observed. */
  fail(): void {
    this.failing = true;
    this.highSince = null;
    this.lowSince = null;
  }
}

/** Rough context of a run: what the provider last reported, else the thread (≈3 chars/token), else a new worker's. */
export function runContextTokens(run: { last_prompt_tokens: number | null; messages_json: string | null; prompt: string }): number {
  if (run.last_prompt_tokens) return run.last_prompt_tokens;
  return Math.max(Math.ceil((run.messages_json?.length ?? 0) / 3), freshContextTokens(run.prompt));
}

export function freshContextTokens(prompt: string): number {
  return Math.ceil(prompt.length / 3) + FRESH_BASE_TOKENS;
}

export type Admission = "carry" | "fresh" | "defer";

/**
 * Context admission. A carry that does not fit becomes a fresh hand-off when that fits; otherwise the job
 * waits, except that an idle fleet always runs one (the cheaper way) so an oversized job cannot deadlock it.
 */
export function admit(i: { budget: number; inflightTokens: number; inflightRuns: number; carryTokens: number | null; freshTokens: number }): Admission {
  const fits = (t: number) => i.inflightTokens + t <= i.budget;
  if (i.carryTokens !== null && fits(i.carryTokens)) return "carry";
  if (fits(i.freshTokens) || i.inflightRuns === 0) return "fresh";
  return "defer";
}

/** Registry key: scheme + host + port, so /v1, /c/<client>/v1 and a trailing slash share one row. */
export function normalizeEndpoint(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/** Default registry key. Never empty: an unknown endpoint still shares one bucket rather than dropping the cap. */
export function resolveEndpoint(def: PipelineDef, fallback?: string): string {
  const url = def.endpoint ?? fallback ?? def.capacity?.metricsUrl;
  return url ? normalizeEndpoint(url) : "(default)";
}

export function metricsUrlFor(cfg: CapacityDef, endpoint: string): string | null {
  if (cfg.metricsUrl) return cfg.metricsUrl;
  return endpoint.startsWith("http") ? `${endpoint}/metrics` : null;
}

export interface EndpointHolder {
  owner: string;
  workers: number;
  expires_at: number;
}

export function endpointHolders(db: Database, endpoint: string, now: number): EndpointHolder[] {
  return db
    .query("SELECT owner, workers, expires_at FROM endpoint_workers WHERE endpoint = ? AND expires_at > ? AND workers > 0 ORDER BY owner")
    .all(endpoint, now) as EndpointHolder[];
}

export function endpointKeys(db: Database, now: number): string[] {
  return (db.query("SELECT DISTINCT endpoint FROM endpoint_workers WHERE expires_at > ? AND workers > 0 ORDER BY endpoint").all(now) as Array<{ endpoint: string }>).map((r) => r.endpoint);
}

/** Set an owner's worker count (a fleet's heartbeat, or `fleet reserve`). Zero workers clears the row. */
export function setEndpointWorkers(db: Database, endpoint: string, owner: string, workers: number, ttlMs: number, now: number): void {
  if (workers <= 0) {
    db.query("DELETE FROM endpoint_workers WHERE endpoint = ? AND owner = ?").run(endpoint, owner);
    return;
  }
  db.query(
    `INSERT INTO endpoint_workers (endpoint, owner, workers, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint, owner) DO UPDATE SET workers = excluded.workers, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
  ).run(endpoint, owner, workers, now + ttlMs, now);
}

/**
 * Atomically raise an owner's count to `want` if the endpoint stays within `cap`. The IMMEDIATE transaction is
 * what stops two daemons ticking at the same moment from each taking the last slot.
 */
export function claimEndpoint(db: Database, endpoint: string, owner: string, want: number, cap: number, ttlMs: number, now: number): boolean {
  return db
    .transaction(() => {
      const others = endpointHolders(db, endpoint, now)
        .filter((h) => h.owner !== owner)
        .reduce((a, h) => a + h.workers, 0);
      if (others + want > cap) return false;
      setEndpointWorkers(db, endpoint, owner, want, ttlMs, now);
      return true;
    })
    .immediate();
}

export interface CapacityStatus {
  configured: number;
  seats: number;
  metrics: Metrics | null;
  metrics_age_ms: number | null;
  metrics_failing: boolean;
  endpoint: string | null;
  endpoint_cap: number | null;
  endpoint_holders: EndpointHolder[];
}

export interface CapacityGateDeps {
  ledger: FleetLedger;
  agents: AgentStore;
  def: () => PipelineDef;
  fetcher: MetricsFetcher;
  /** Provider base URL of the worker config, when known. */
  endpoint?: string | undefined;
  now: () => number;
  event: (kind: string, data: unknown, jobId?: string) => void;
  track: (key: string, work: Promise<void>) => void;
}

/** The scheduler's view of the three limits; holds the poll timer and the registry heartbeat. */
export class CapacityGate {
  readonly governor = new SeatGovernor();
  private lastPoll = Number.NEGATIVE_INFINITY;
  private polling = false;
  private capped = false;
  /** Jobs whose admission-defer event is already out (one per wait, not one per tick). */
  private readonly deferred = new Set<string>();

  constructor(private readonly d: CapacityGateDeps) {}

  private get db(): Database {
    return this.d.ledger.db;
  }

  private get configured(): number {
    return this.d.def().seats ?? 3;
  }

  private get owner(): string {
    return `fleet:${this.d.def().name}`;
  }

  private get endpoint(): string {
    return resolveEndpoint(this.d.def(), this.d.endpoint);
  }

  /** Publish our own count when anyone could care: an unconfigured fleet still loads the endpoint others cap. */
  private get registered(): boolean {
    const def = this.d.def();
    return Boolean(def.maxEndpointWorkers || def.endpoint || this.d.endpoint);
  }

  seats(): number {
    return this.d.def().capacity ? this.governor.seats(this.configured) : this.configured;
  }

  tick(used: number): void {
    if (this.registered) setEndpointWorkers(this.db, this.endpoint, this.owner, used, HEARTBEAT_TTL_MS, this.d.now());
    this.poll();
  }

  private poll(): void {
    const cfg = this.d.def().capacity;
    if (!cfg || this.polling) return;
    const url = metricsUrlFor(cfg, this.endpoint);
    if (!url) return;
    const pollMs = Math.min(MAX_POLL_MS, ((cfg.sustainS ?? SUSTAIN_S) * 1000) / 4);
    if (this.d.now() - this.lastPoll < pollMs) return;
    this.lastPoll = this.d.now();
    this.polling = true;
    this.d.track(
      CAPACITY_POLL_KEY,
      this.d
        .fetcher(url)
        .then((text) => {
          const m = parseMetrics(text);
          if (!m) throw new Error("no vllm metrics in the response");
          if (this.governor.failing) this.d.event("capacity-metrics-ok", { url });
          const adj = this.governor.observe(m, cfg, this.configured, this.d.now());
          if (adj) this.d.event("seats-adjust", adj);
        })
        .catch((e) => {
          if (!this.governor.failing) this.d.event("capacity-metrics-failed", { url, error: e instanceof Error ? e.message : String(e), seats: this.seats() });
          this.governor.fail();
        })
        .finally(() => {
          this.polling = false;
        }),
    );
  }

  /** The runs holding seats right now (job stages + the integrator). */
  private inflightRuns(): RunRow[] {
    const { ledger, agents } = this.d;
    const name = this.d.def().name;
    const def = this.d.def();
    const ids = ledger
      .jobs(name, "running")
      .map((j) => ledger.latestStageRun(name, j.job_id))
      .filter((sr) => !offEndpoint(def.stages.find((s) => s.id === sr?.stage), def))
      .map((sr) => sr?.run_id);
    const b = ledger.activeBatch(name);
    if (b?.status === "building") ids.push(b.run_id ?? undefined);
    return ids.flatMap((id) => {
      const r = id ? agents.getRun(id) : null;
      return r ? [r] : [];
    });
  }

  /** kvBudgetTokens verdict for a job's next run; `carry` is the finished thread it would continue, if any. "carry" also means no budget set. */
  admitJob(jobId: string, stageId: string, carry: RunRow | null, prompt: string): Admission {
    const budget = this.d.def().kvBudgetTokens;
    if (!budget) return "carry";
    const runs = this.inflightRuns();
    const inflightTokens = runs.reduce((a, r) => a + runContextTokens(r), 0);
    const freshTokens = freshContextTokens(prompt);
    const carryTokens = carry ? runContextTokens(carry) : null;
    const verdict = admit({ budget, inflightTokens, inflightRuns: runs.length, carryTokens, freshTokens });
    if (verdict !== "defer") this.deferred.delete(jobId);
    else if (!this.deferred.has(jobId)) {
      this.deferred.add(jobId);
      this.d.event("admission-defer", { stage: stageId, inflightTokens, inflightRuns: runs.length, expected: carryTokens ?? freshTokens, budget }, jobId);
    }
    return verdict;
  }

  /** Same budget and cap for the integrator; `carry` is the finished thread a retry would continue, if any. */
  admitIntegrator(carry: RunRow | null, prompt: string, used: number): Admission {
    const budget = this.d.def().kvBudgetTokens;
    let verdict: Admission = "carry";
    if (budget) {
      const runs = this.inflightRuns();
      const inflightTokens = runs.reduce((a, r) => a + runContextTokens(r), 0);
      verdict = admit({ budget, inflightTokens, inflightRuns: runs.length, carryTokens: carry ? runContextTokens(carry) : null, freshTokens: freshContextTokens(prompt) });
    }
    return verdict !== "defer" && this.claim(used) ? verdict : "defer";
  }

  /** Take one more endpoint slot on top of `used`; false when the cross-fleet cap is reached. */
  claim(used: number): boolean {
    const cap = this.d.def().maxEndpointWorkers;
    if (!cap) return true;
    return this.noteCap(claimEndpoint(this.db, this.endpoint, this.owner, used + 1, cap, HEARTBEAT_TTL_MS, this.d.now()), cap);
  }

  /** Would claim() succeed? Takes nothing: a preflight asks before it spends a probe on a launch that cannot happen. */
  hasEndpointSlot(used: number): boolean {
    const cap = this.d.def().maxEndpointWorkers;
    if (!cap) return true;
    const others = endpointHolders(this.db, this.endpoint, this.d.now())
      .filter((h) => h.owner !== this.owner)
      .reduce((a, h) => a + h.workers, 0);
    return this.noteCap(others + used + 1 <= cap, cap);
  }

  private noteCap(ok: boolean, cap: number): boolean {
    if (!ok && !this.capped) this.d.event("endpoint-capped", { endpoint: this.endpoint, cap, holders: endpointHolders(this.db, this.endpoint, this.d.now()) });
    this.capped = !ok;
    return ok;
  }

  status(): CapacityStatus {
    const g = this.governor;
    const cap = this.d.def().maxEndpointWorkers ?? null;
    return {
      configured: this.configured,
      seats: this.seats(),
      metrics: g.last,
      metrics_age_ms: g.lastAt === null ? null : this.d.now() - g.lastAt,
      metrics_failing: g.failing,
      endpoint: cap || this.registered ? this.endpoint : null,
      endpoint_cap: cap,
      endpoint_holders: cap || this.registered ? endpointHolders(this.db, this.endpoint, this.d.now()) : [],
    };
  }
}
