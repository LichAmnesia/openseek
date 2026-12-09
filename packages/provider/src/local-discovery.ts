// Local / self-hosted model discovery. Probes OpenAI-compatible endpoints
// (`GET <base>/models`) so setup can list real model ids instead of making
// the user type them, and picks the matching provider id from the server
// fingerprint (vLLM / Ollama / LM Studio / SGLang / llama.cpp).

export type LocalServerKind = "vllm" | "ollama" | "lmstudio" | "sglang" | "llamacpp" | "unknown";

export interface DiscoveredModel {
  id: string;
  /** Max context the server advertises (vLLM `max_model_len`), if any. */
  contextWindow?: number;
}

export interface ProbeResult {
  ok: boolean;
  baseURL: string;
  server: LocalServerKind;
  models: DiscoveredModel[];
  latencyMs: number;
  error?: string;
}

/** Well-known local ports, checked in this order by `scanLocalEndpoints`. */
export const WELL_KNOWN_LOCAL_ENDPOINTS: readonly string[] = [
  "http://127.0.0.1:8000/v1", // vLLM
  "http://127.0.0.1:11434/v1", // Ollama
  "http://127.0.0.1:1234/v1", // LM Studio
  "http://127.0.0.1:30000/v1", // SGLang
  "http://127.0.0.1:8080/v1", // llama.cpp server
];

/** Provider id to use for a detected server kind. */
export function providerForServer(kind: LocalServerKind): string {
  if (kind === "vllm" || kind === "ollama" || kind === "sglang") return kind;
  return "custom";
}

/** Provider ids that point at a self-hosted endpoint (no API key, base URL matters). */
export const LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set(["vllm", "ollama", "sglang", "custom"]);

/**
 * Accept what people actually type — `10.0.0.5:8000`, `http://box:8000`,
 * `http://box:8000/v1/`, an osp route `http://box:8002/c/tag/v1` — and return
 * a base URL ending in `/v1` (or the given versioned path) with no trailing slash.
 */
export function normalizeBaseURL(input: string): string {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  s = s.replace(/\/+$/, "");
  s = s.replace(/\/(chat\/completions|completions|models)$/i, "");
  const path = new URL(s).pathname;
  if (!/\/v\d+$/.test(path)) s = `${s}/v1`;
  return s;
}

function detectServer(raw: unknown, base: string): LocalServerKind {
  const data = (raw as { data?: Array<Record<string, unknown>> })?.data ?? [];
  const owners = new Set(data.map((m) => String(m.owned_by ?? "").toLowerCase()));
  if (owners.has("vllm") || data.some((m) => typeof m.max_model_len === "number")) return "vllm";
  if (owners.has("sglang")) return "sglang";
  if (owners.has("llamacpp") || owners.has("llama.cpp")) return "llamacpp";
  if (owners.has("organization_owner")) return "lmstudio";
  if (owners.has("library") || /:11434\b/.test(base)) return "ollama";
  return "unknown";
}

export async function probeEndpoint(
  input: string,
  opts: { apiKey?: string; fetchFn?: typeof fetch; timeoutMs?: number; retries?: number } = {},
): Promise<ProbeResult> {
  // One retry on connection-level failures (not HTTP errors): a transient
  // refused/reset on a LAN box shouldn't read as "server not there".
  let r = await probeOnce(input, opts);
  for (let i = 0; i < (opts.retries ?? 1) && !r.ok && r.error && !r.error.startsWith("HTTP") && r.error !== "invalid URL"; i++) {
    await new Promise((res) => setTimeout(res, 300));
    r = await probeOnce(input, opts);
  }
  return r;
}

async function probeOnce(
  input: string,
  opts: { apiKey?: string; fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<ProbeResult> {
  let baseURL: string;
  try {
    baseURL = normalizeBaseURL(input);
  } catch {
    return { ok: false, baseURL: input, server: "unknown", models: [], latencyMs: 0, error: "invalid URL" };
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const t0 = performance.now();
  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
    const res = await fetchFn(`${baseURL}/models`, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
    });
    const latencyMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (needs an API key?)" : "";
      return { ok: false, baseURL, server: "unknown", models: [], latencyMs, error: `HTTP ${res.status}${hint}` };
    }
    const raw = (await res.json()) as { data?: Array<Record<string, unknown>> };
    const models: DiscoveredModel[] = (raw.data ?? [])
      .filter((m) => typeof m.id === "string")
      .map((m) => {
        const out: DiscoveredModel = { id: m.id as string };
        if (typeof m.max_model_len === "number") out.contextWindow = m.max_model_len;
        return out;
      });
    return { ok: true, baseURL, server: detectServer(raw, baseURL), models, latencyMs };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, baseURL, server: "unknown", models: [], latencyMs, error: msg };
  }
}

/**
 * Probe the well-known local ports (plus `OPENSEEK_LOCAL_ENDPOINTS`, a
 * comma-separated list of extra URLs, e.g. a LAN GPU box) in parallel and
 * return the reachable ones in priority order.
 */
export async function scanLocalEndpoints(
  opts: { extra?: string[]; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProbeResult[]> {
  const fromEnv = (process.env.OPENSEEK_LOCAL_ENDPOINTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const targets = [...(opts.extra ?? []), ...fromEnv, ...WELL_KNOWN_LOCAL_ENDPOINTS];
  const seen = new Set<string>();
  const unique = targets.filter((t) => {
    let k: string;
    try {
      k = normalizeBaseURL(t);
    } catch {
      return false;
    }
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const results = await Promise.all(
    unique.map((t) => probeEndpoint(t, { fetchFn: opts.fetchFn, timeoutMs: opts.timeoutMs ?? 1500, retries: 0 })),
  );
  return results.filter((r) => r.ok);
}
