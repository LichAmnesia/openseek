// The Usage page's numbers (`server.getUsageSummary`), after upstream's UsageService
// (pingdotgg/t3code apps/server/src/usage@962ed9cb, MIT; see NOTICE), smaller:
// - OpenSeek's own runs count from the tokens each run recorded (RunDoc.usage).
// - Claude Code and Codex count from their session transcripts on this machine, read only once
//   the user allowed it for that provider (`usageAccess: "allowed"` in its instance settings);
//   until then the summary asks (`accessRequests`) and reads nothing. Only the usage fields of
//   each line are kept; prompts and replies are never stored or sent anywhere.
// - Prices come from LiteLLM's public price list, fetched at most once a day.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

import type { OrchStore } from "./store.ts";

export const USAGE_CONTRACT_VERSION = 6;
const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const RATES_TTL_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type Provider = "claude" | "codex" | "openseek";

interface Totals {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface UsageRecord {
  readonly provider: Provider;
  readonly timestampMs: number;
  readonly model: string;
  readonly sessionId: string;
  readonly totals: Totals;
  readonly reportedCostUsd: number | null;
  readonly dedupeKey: string | null;
}

interface Rate {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface ModelSelector {
  readonly provider?: string;
  readonly model: string;
}

export interface UsageSummaryInput {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly resolution?: "day" | "hour";
  readonly sinceTime?: string;
  readonly untilTime?: string;
  readonly modelFilter?: {
    readonly include?: ReadonlyArray<ModelSelector>;
    readonly exclude?: ReadonlyArray<ModelSelector>;
  };
  readonly ifRevision?: string;
}

/** Thrown for a bad window; the handler maps it to the wire `UsageReadError`. */
export class UsageWindowError extends Error {}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
const timestamp = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

/** One Claude Code transcript line: an assistant message's usage (upstream claudeUsage.ts). */
export function parseClaudeLine(line: string): UsageRecord | null {
  if (!line.includes('"usage"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const entry = record(parsed);
  if (entry?.type !== "assistant") return null;
  const message = record(entry.message);
  const usage = record(message?.usage);
  const at = timestamp(entry.timestamp);
  const model = typeof message?.model === "string" ? message.model : "";
  if (!message || !usage || at === null || model === "" || model === "<synthetic>") return null;
  const messageId = typeof message.id === "string" ? message.id : null;
  const requestId = typeof entry.requestId === "string" ? entry.requestId : null;
  const cost = entry.costUSD;
  return {
    provider: "claude",
    timestampMs: at,
    model,
    sessionId: typeof entry.sessionId === "string" ? entry.sessionId : "",
    totals: {
      uncachedInputTokens: count(usage.input_tokens),
      cachedInputTokens: count(usage.cache_read_input_tokens),
      cacheCreationTokens: count(usage.cache_creation_input_tokens),
      outputTokens: count(usage.output_tokens),
      reasoningTokens: 0,
    },
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    // Claude Code repeats a message's usage on each of its content blocks.
    dedupeKey: messageId === null && requestId === null ? null : `${messageId ?? ""}:${requestId ?? ""}`,
  };
}

/**
 * One Codex rollout: `token_count` events carry the last request's usage and the running total;
 * the model comes from the latest `turn_context`. A repeated running total is the same request.
 */
export function parseCodexRollout(text: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  let model = "";
  let sessionId = "";
  let lastTotal: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"') && !line.includes('"session_meta"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = record(parsed);
    const payload = record(entry?.payload);
    if (!entry || !payload) continue;
    if (entry.type === "session_meta") {
      if (sessionId === "" && typeof payload.id === "string") sessionId = payload.id;
      continue;
    }
    if (entry.type === "turn_context") {
      if (typeof payload.model === "string" && payload.model !== "") model = payload.model;
      continue;
    }
    if (payload.type !== "token_count") continue;
    const info = record(payload.info);
    const last = record(info?.last_token_usage);
    const at = timestamp(entry.timestamp);
    if (!info || !last || at === null || model === "") continue;
    const total = info.total_token_usage === undefined ? null : JSON.stringify(info.total_token_usage);
    if (total !== null && total === lastTotal) continue;
    lastTotal = total;
    const input = count(last.input_tokens);
    const output = count(last.output_tokens);
    if (input + output === 0) continue;
    const cached = Math.min(count(last.cached_input_tokens), input);
    out.push({
      provider: "codex",
      timestampMs: at,
      model,
      sessionId,
      totals: {
        uncachedInputTokens: input - cached,
        cachedInputTokens: cached,
        cacheCreationTokens: 0,
        outputTokens: output,
        reasoningTokens: Math.min(count(last.reasoning_output_tokens), output),
      },
      reportedCostUsd: null,
      dedupeKey: null,
    });
  }
  return out;
}

/** LiteLLM's per-token prices for the models a transcript names. */
export function parseRates(table: Record<string, unknown>): Map<string, Rate> {
  const rates = new Map<string, Rate>();
  for (const [name, value] of Object.entries(table)) {
    const entry = record(value);
    const input = entry?.input_cost_per_token;
    const output = entry?.output_cost_per_token;
    if (typeof input !== "number" || typeof output !== "number") continue;
    const cacheRead = entry?.cache_read_input_token_cost;
    const cacheWrite = entry?.cache_creation_input_token_cost;
    rates.set(name, {
      input,
      output,
      cacheRead: typeof cacheRead === "number" ? cacheRead : input,
      cacheWrite: typeof cacheWrite === "number" ? cacheWrite : input,
    });
  }
  return rates;
}

export function rateFor(rates: ReadonlyMap<string, Rate>, provider: Provider, model: string): Rate | null {
  const undated = model.replace(/-\d{8}$/, "");
  const prefix = provider === "claude" ? "anthropic/" : provider === "codex" ? "openai/" : "";
  for (const candidate of [model, undated, `${prefix}${model}`, `${prefix}${undated}`]) {
    const rate = rates.get(candidate);
    if (rate) return rate;
  }
  return null;
}

interface FileScan {
  readonly key: string;
  readonly records: UsageRecord[];
  readonly malformed: number;
}

function jsonlFiles(dir: string, since: number, out: string[] = []): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) jsonlFiles(path, since, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        if (statSync(path).mtimeMs >= since) out.push(path);
      } catch {
        // Gone since the listing.
      }
    }
  }
  return out;
}

export interface UsageServiceOptions {
  readonly store: OrchStore;
  /** Server settings (providerInstances carry `enabled` and `usageAccess`). */
  readonly settings: () => Record<string, unknown>;
  /** The providers this server lists, for which ones are installed and enabled. */
  readonly providers: () => ReadonlyArray<unknown>;
  readonly home: string;
  readonly env?: Record<string, string | undefined>;
  /** Fetches LiteLLM's price list; tests swap it. */
  readonly fetchRates?: () => Promise<Record<string, unknown> | null>;
  readonly now?: () => number;
}

const TRANSCRIPTS: ReadonlyArray<{ instanceId: string; driver: string; provider: Provider }> = [
  { instanceId: "claudeAgent", driver: "claudeAgent", provider: "claude" },
  { instanceId: "codex", driver: "codex", provider: "codex" },
];

export class UsageService {
  private readonly cache = new Map<string, FileScan>();
  private rates: Map<string, Rate> | null = null;
  private ratesFetchedAt = 0;
  private ratesFetch: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: UsageServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private transcriptDir(provider: Provider): string {
    const env = this.options.env ?? process.env;
    if (provider === "claude") return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(this.options.home, ".claude"), "projects");
    return resolve(env.CODEX_HOME?.trim() || join(this.options.home, ".codex"), "sessions");
  }

  /** Transcript providers that are installed and enabled, with the user's answer about reading them. */
  private transcriptInstances() {
    const instances = (record(this.options.settings().providerInstances) ?? {}) as Record<string, Record<string, unknown>>;
    const listed = new Map(
      this.options.providers().flatMap((entry) => {
        const provider = record(entry);
        return provider && typeof provider.instanceId === "string" ? [[provider.instanceId, provider] as const] : [];
      }),
    );
    return TRANSCRIPTS.flatMap((reader) => {
      const provider = listed.get(reader.instanceId);
      const configured = instances[reader.instanceId];
      if (!provider || provider.installed === false || configured?.enabled === false || provider.enabled === false) return [];
      return [{ ...reader, access: configured?.usageAccess as "allowed" | "denied" | undefined }];
    });
  }

  private async ensureRates(force: boolean): Promise<"fresh" | "cached" | "unavailable"> {
    const stale = this.now() - this.ratesFetchedAt > RATES_TTL_MS;
    if (force || this.rates === null || stale) {
      this.ratesFetch ??= (async () => {
        try {
          const table = await (this.options.fetchRates ?? fetchLiteLlmRates)();
          if (table) {
            this.rates = parseRates(table);
            this.ratesFetchedAt = this.now();
          }
        } catch {
          // Keep the last list.
        } finally {
          this.ratesFetch = null;
        }
      })();
      await this.ratesFetch;
      if (this.rates === null) return "unavailable";
      return this.now() - this.ratesFetchedAt < 5_000 ? "fresh" : "cached";
    }
    return "cached";
  }

  pricing(status: "fresh" | "cached" | "unavailable") {
    return {
      status,
      source: "LiteLLM",
      fetchedAt: this.ratesFetchedAt === 0 ? null : new Date(this.ratesFetchedAt).toISOString(),
      knownModels: this.rates?.size ?? 0,
    };
  }

  /** `server.refreshUsageRates`. */
  async refreshRates() {
    return this.pricing(await this.ensureRates(true));
  }

  private scanFile(provider: Provider, path: string): FileScan {
    const stat = statSync(path);
    const key = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.cache.get(path);
    if (cached?.key === key) return cached;
    const text = readFileSync(path, "utf8");
    let records: UsageRecord[];
    let malformed = 0;
    if (provider === "codex") records = parseCodexRollout(text);
    else {
      records = [];
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const parsed = parseClaudeLine(line);
        if (parsed) records.push(parsed);
        else if (line.includes('"usage"') && line.includes('"assistant"')) {
          try {
            JSON.parse(line);
          } catch {
            malformed += 1;
          }
        }
      }
    }
    const scan = { key, records, malformed };
    this.cache.set(path, scan);
    return scan;
  }

  private openseekRecords(): UsageRecord[] {
    const out: UsageRecord[] = [];
    for (const thread of this.options.store.threads.values()) {
      for (const run of thread.runs) {
        const usage = run.usage;
        const at = timestamp(run.startedAt ?? run.requestedAt);
        if (!usage || at === null) continue;
        out.push({
          provider: "openseek",
          timestampMs: at,
          model: usage.model,
          sessionId: thread.id,
          totals: {
            uncachedInputTokens: usage.uncachedInputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheCreationTokens: usage.cacheCreationTokens,
            outputTokens: usage.outputTokens,
            reasoningTokens: usage.reasoningTokens,
          },
          reportedCostUsd: null,
          dedupeKey: null,
        });
      }
    }
    return out;
  }

  /** `server.getUsageSummary`. */
  async summary(input: UsageSummaryInput) {
    const started = this.now();
    if (input.sinceDay > input.untilDay) throw new UsageWindowError("sinceDay is after untilDay.");
    let dayOf: (ms: number) => string;
    try {
      const format = new Intl.DateTimeFormat("en-CA", {
        timeZone: input.timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      dayOf = (ms) => format.format(ms);
    } catch {
      throw new UsageWindowError(`Unknown time zone ${input.timeZone}.`);
    }
    const hourly = input.resolution === "hour" && input.sinceTime !== undefined ? timestamp(input.sinceTime) : null;
    const untilHour = input.untilTime === undefined ? null : timestamp(input.untilTime);
    // Files untouched since two days before the window cannot hold records in it.
    const scanSince = (timestamp(`${input.sinceDay}T00:00:00Z`) ?? 0) - 2 * DAY_MS;
    const pricingStatus = await this.ensureRates(false);
    const rates = this.rates ?? new Map<string, Rate>();
    const selected = (selectors: ReadonlyArray<ModelSelector> | undefined, r: UsageRecord) =>
      (selectors ?? []).some((selector) => selector.model === r.model && (selector.provider === undefined || selector.provider === r.provider));
    const keep = (r: UsageRecord) =>
      (input.modelFilter?.include === undefined || selected(input.modelFilter.include, r)) &&
      !selected(input.modelFilter?.exclude, r);

    const sources: Record<string, unknown>[] = [];
    const accessRequests: Record<string, unknown>[] = [];
    const recordsBySource: Array<{ provider: Provider; records: UsageRecord[]; source: Record<string, unknown> }> = [];
    for (const instance of this.transcriptInstances()) {
      const dir = this.transcriptDir(instance.provider);
      if (instance.access === undefined) {
        accessRequests.push({ instanceId: instance.instanceId, driver: instance.driver, provider: instance.provider, paths: [dir] });
        continue;
      }
      if (instance.access !== "allowed") continue;
      const fingerprint = {
        hostId: hostname(),
        provider: instance.provider,
        resolvedHomePath: dir,
        volumeId: existsSync(dir) ? `${statSync(dir).dev}:${statSync(dir).ino}` : "",
      };
      if (!existsSync(dir)) {
        sources.push({ fingerprint, status: "missing", scannedFiles: 0, skippedFiles: 0, malformedRecords: 0, distinctSessions: 0, message: null });
        continue;
      }
      const records: UsageRecord[] = [];
      let malformed = 0;
      let scanned = 0;
      let skipped = 0;
      for (const file of jsonlFiles(dir, scanSince)) {
        try {
          const scan = this.scanFile(instance.provider, file);
          records.push(...scan.records);
          malformed += scan.malformed;
          scanned += 1;
        } catch {
          skipped += 1;
        }
      }
      const source = { fingerprint, status: skipped > 0 ? "partial" : "ok", scannedFiles: scanned, skippedFiles: skipped, malformedRecords: malformed, distinctSessions: 0, message: null };
      sources.push(source);
      recordsBySource.push({ provider: instance.provider, records, source });
    }
    const own = this.openseekRecords();
    const ownSource = {
      fingerprint: { hostId: hostname(), provider: "openseek", resolvedHomePath: "openseek-runs", volumeId: "" },
      status: "ok",
      scannedFiles: 0,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 0,
      message: null,
    };
    sources.unshift(ownSource);
    recordsBySource.unshift({ provider: "openseek", records: own, source: ownSource });

    interface Bucket {
      day: string;
      hourStart?: string;
      provider: Provider;
      model: string;
      totals: Totals;
      costUsd: number;
      cacheSavingsUsd: number;
      categoryCostUsd: { input: number; cacheRead: number; cacheWrite: number; output: number };
      reported: number;
      priced: number;
      records: number;
      unpricedRecords: number;
      unpricedTokens: number;
      sessions: Set<string>;
    }
    const buckets = new Map<string, Bucket>();
    for (const { records, source } of recordsBySource) {
      const seen = new Map<string, UsageRecord>();
      const sessions = new Set<string>();
      const unique: UsageRecord[] = [];
      for (const r of records) {
        if (r.dedupeKey === null) {
          unique.push(r);
          continue;
        }
        // Claude Code's streamed blocks grow toward the final usage: keep the largest.
        const prior = seen.get(r.dedupeKey);
        if (!prior) {
          seen.set(r.dedupeKey, r);
          unique.push(r);
        } else if (r.totals.outputTokens > prior.totals.outputTokens) {
          unique[unique.indexOf(prior)] = r;
          seen.set(r.dedupeKey, r);
        }
      }
      for (const r of unique) {
        const day = dayOf(r.timestampMs);
        if (day < input.sinceDay || day > input.untilDay) continue;
        if (hourly !== null && (r.timestampMs < hourly || (untilHour !== null && r.timestampMs >= untilHour))) continue;
        if (!keep(r)) continue;
        sessions.add(r.sessionId);
        const hourStart =
          hourly === null ? undefined : new Date(hourly + Math.floor((r.timestampMs - hourly) / HOUR_MS) * HOUR_MS).toISOString();
        const key = `${day}\0${hourStart ?? ""}\0${r.provider}\0${r.model}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = {
            day,
            ...(hourStart === undefined ? {} : { hourStart }),
            provider: r.provider,
            model: r.model,
            totals: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
            costUsd: 0,
            cacheSavingsUsd: 0,
            categoryCostUsd: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
            reported: 0,
            priced: 0,
            records: 0,
            unpricedRecords: 0,
            unpricedTokens: 0,
            sessions: new Set(),
          };
          buckets.set(key, bucket);
        }
        const t = r.totals;
        bucket.totals.uncachedInputTokens += t.uncachedInputTokens;
        bucket.totals.cachedInputTokens += t.cachedInputTokens;
        bucket.totals.cacheCreationTokens += t.cacheCreationTokens;
        bucket.totals.outputTokens += t.outputTokens;
        bucket.totals.reasoningTokens += t.reasoningTokens;
        bucket.records += 1;
        bucket.sessions.add(r.sessionId);
        const rate = rateFor(rates, r.provider, r.model);
        if (rate) {
          const input = t.uncachedInputTokens * rate.input;
          const cacheRead = t.cachedInputTokens * rate.cacheRead;
          const cacheWrite = t.cacheCreationTokens * rate.cacheWrite;
          const output = t.outputTokens * rate.output;
          bucket.categoryCostUsd.input += input;
          bucket.categoryCostUsd.cacheRead += cacheRead;
          bucket.categoryCostUsd.cacheWrite += cacheWrite;
          bucket.categoryCostUsd.output += output;
          bucket.cacheSavingsUsd += t.cachedInputTokens * Math.max(0, rate.input - rate.cacheRead);
          if (r.reportedCostUsd === null) {
            bucket.costUsd += input + cacheRead + cacheWrite + output;
            bucket.priced += 1;
          }
        }
        if (r.reportedCostUsd !== null) {
          bucket.costUsd += r.reportedCostUsd;
          bucket.reported += 1;
        } else if (!rate) {
          bucket.unpricedRecords += 1;
          bucket.unpricedTokens += t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens;
        }
      }
      source.distinctSessions = sessions.size;
    }
    const wireBuckets = [...buckets.values()]
      .sort((a, b) => (a.day + (a.hourStart ?? "")).localeCompare(b.day + (b.hourStart ?? "")) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))
      .map((bucket) => ({
        day: bucket.day,
        ...(bucket.hourStart === undefined ? {} : { hourStart: bucket.hourStart }),
        provider: bucket.provider,
        model: bucket.model,
        totals: bucket.totals,
        costUsd: bucket.costUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        ...(bucket.unpricedRecords < bucket.records ? { categoryCostUsd: bucket.categoryCostUsd } : {}),
        costSource:
          bucket.unpricedRecords === bucket.records ? "unpriced" : bucket.reported > bucket.priced ? "providerReported" : "modelPriced",
        records: bucket.records,
        unpricedRecords: bucket.unpricedRecords,
        unpricedTokens: bucket.unpricedTokens,
        sessions: bucket.sessions.size,
      }));
    const revision = createHash("sha256").update(JSON.stringify(wireBuckets)).digest("hex").slice(0, 32);
    const notModified = input.ifRevision !== undefined && input.ifRevision === revision;
    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: new Date(this.now()).toISOString(),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: notModified ? [] : wireBuckets,
      sources,
      pricing: this.pricing(pricingStatus),
      scanDurationMs: Math.max(0, Math.round(this.now() - started)),
      ...(input.modelFilter ? { modelFilter: input.modelFilter } : {}),
      accessRequests,
      revision,
      ...(notModified ? { notModified: true as const } : {}),
    };
  }
}

async function fetchLiteLlmRates(): Promise<Record<string, unknown> | null> {
  const response = await fetch(LITELLM_RATES_URL, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) return null;
  return (await response.json()) as Record<string, unknown>;
}
