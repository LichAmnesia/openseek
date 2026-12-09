// `openseek local [URL]` — one command from "I have a model server" to a
// working config: probe (or scan well-known ports), list real model ids,
// pick provider from the server fingerprint, run a one-turn smoke test, then
// write ~/.openseek/config.toml. Nothing is saved if the smoke test fails.

import {
  getProvider,
  type LLMProvider,
  loadConfig,
  type ProbeResult,
  probeEndpoint,
  providerForServer,
  saveUserConfig,
  scanLocalEndpoints,
  WELL_KNOWN_LOCAL_ENDPOINTS,
} from "@openseek/provider";
import { runSession } from "@openseek/session";

export const LOCAL_HELP = `openseek local — point OpenSeek at a local / self-hosted model server

  openseek local                      scan well-known local ports (vLLM 8000, Ollama 11434,
                                      LM Studio 1234, SGLang 30000, llama.cpp 8080)
  openseek local <url>                use a specific server, e.g. 10.0.0.5:8000 or
                                      http://gpu-box:8002/c/my-tag/v1 (osp proxy route)
Options:
  --model <id>      pick this model (default: ask, or the only/first one)
  --api-key <key>   store this key (default: drop the stored key — it belonged to another server)
  --keep-key        keep the currently stored api_key
  --no-test         skip the one-turn smoke test
  --dry-run         show what would be saved, write nothing
  --list            only list endpoints + models, write nothing

Extra endpoints to scan: OPENSEEK_LOCAL_ENDPOINTS=http://host:8000,http://host2:11434`;

interface LocalFlags {
  url?: string;
  model?: string;
  apiKey?: string;
  keepKey: boolean;
  test: boolean;
  dryRun: boolean;
  list: boolean;
  help: boolean;
}

export function parseLocalFlags(argv: string[]): LocalFlags {
  const f: LocalFlags = { keepKey: false, test: true, dryRun: false, list: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--model") f.model = argv[++i];
    else if (a === "--api-key") f.apiKey = argv[++i];
    else if (a === "--keep-key") f.keepKey = true;
    else if (a === "--no-test") f.test = false;
    else if (a === "--dry-run") f.dryRun = true;
    else if (a === "--list") f.list = true;
    else if (a === "--help" || a === "-h" || a === "help") f.help = true;
    else if (!a.startsWith("-") && f.url === undefined) f.url = a;
  }
  return f;
}

function describe(p: ProbeResult): string {
  return `${p.baseURL}  [${p.server}]  ${p.models.length} model(s)  ${p.latencyMs}ms`;
}

function fmtCtx(n?: number): string {
  if (!n) return "";
  return n >= 1024 ? `  ctx ${Math.round(n / 1024)}K` : `  ctx ${n}`;
}

/** Choose a model: explicit flag > single model > interactive prompt > first. */
export function chooseModel(
  ep: ProbeResult,
  wanted: string | undefined,
  ask: ((q: string) => string | null) | null,
): { model: string | null; note?: string } {
  const ids = ep.models.map((m) => m.id);
  if (wanted) {
    if (ids.length > 0 && !ids.includes(wanted)) return { model: null, note: `model '${wanted}' not served here` };
    return { model: wanted };
  }
  if (ids.length === 0) return { model: null, note: "server lists no models — pass --model <id>" };
  if (ids.length === 1 || !ask) return { model: ids[0] ?? null };
  const answer = ask(`Pick a model [1-${ids.length}] (default 1): `)?.trim();
  const n = answer ? Number(answer) : 1;
  const pick = Number.isInteger(n) && n >= 1 && n <= ids.length ? ids[n - 1] : ids[0];
  return { model: pick ?? null };
}

/** One tool-free turn; returns reply text + timing, or an error message. */
export async function smokeTest(
  provider: LLMProvider,
  model: string,
  baseURL: string,
  apiKey: string,
  timeoutMs = 90_000,
): Promise<{ ok: boolean; ms: number; reply: string; tokensIn: number; error?: string }> {
  const t0 = performance.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let reply = "";
  let tokensIn = 0;
  let error: string | undefined;
  try {
    for await (const ev of runSession(
      {
        messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: OK" }] }],
        mode: "agent",
        reasoningEffort: "off",
        model,
        provider: provider.id,
      },
      { provider, model, tools: new Map(), capability: provider.capability(model), signal: ctl.signal, apiKey, baseURL, maxSteps: 1 },
    )) {
      if (ev.type === "text-delta") reply += ev.delta;
      else if (ev.type === "turn-end") tokensIn = ev.usage?.inputTokens ?? 0;
      else if (ev.type === "error") error = ev.err instanceof Error ? ev.err.message : String(ev.err);
      else if (ev.type === "cancelled") error = `timed out after ${Math.round(timeoutMs / 1000)}s`;
    }
  } finally {
    clearTimeout(timer);
  }
  const ms = Math.round(performance.now() - t0);
  if (!error && reply.trim() === "") error = "empty reply";
  return { ok: !error, ms, reply: reply.trim().slice(0, 200), tokensIn, ...(error ? { error } : {}) };
}

export async function runLocalSetup(argv: string[], workspace = process.cwd()): Promise<number> {
  const f = parseLocalFlags(argv);
  if (f.help) {
    console.log(LOCAL_HELP);
    return 0;
  }
  const before = loadConfig(workspace);
  const found = f.url
    ? [await probeEndpoint(f.url, { apiKey: f.apiKey, timeoutMs: 5000 })]
    : await scanLocalEndpoints();
  const reachable = found.filter((p) => p.ok);

  if (reachable.length === 0) {
    if (f.url) console.error(`✗ ${found[0]?.baseURL ?? f.url}: ${found[0]?.error ?? "unreachable"}`);
    else {
      console.error("✗ no local model server found on the well-known ports:");
      for (const e of WELL_KNOWN_LOCAL_ENDPOINTS) console.error(`    ${e}`);
      console.error("  Pass the server explicitly:  openseek local <host:port>");
    }
    return 1;
  }

  for (const p of reachable) {
    console.log(`✓ ${describe(p)}`);
    for (const [i, m] of p.models.entries()) console.log(`    ${i + 1}. ${m.id}${fmtCtx(m.contextWindow)}`);
  }
  if (f.list) return 0;

  const ep = reachable[0] as ProbeResult;
  const ask = process.stdin.isTTY && !f.dryRun ? (q: string) => prompt(q) : null;
  const { model, note } = chooseModel(ep, f.model, ask);
  if (!model) {
    console.error(`✗ ${note}`);
    return 1;
  }
  const providerId = providerForServer(ep.server);
  const provider = getProvider(providerId);
  if (!provider) {
    console.error(`✗ provider '${providerId}' not registered`);
    return 1;
  }
  const apiKey = f.apiKey ?? (f.keepKey ? before.apiKey : "");

  if (f.test) {
    process.stdout.write(`… smoke test: ${model} `);
    const r = await smokeTest(provider, model, ep.baseURL, apiKey);
    if (!r.ok) {
      console.log(`✗ ${r.error}`);
      console.error("Nothing saved. Fix the server/model, or rerun with --no-test.");
      return 1;
    }
    console.log(`✓ ${r.ms}ms, reply "${r.reply}"${r.tokensIn ? `, ${r.tokensIn} prompt tokens` : " (no usage reported)"}`);
  }

  const values = {
    provider: providerId,
    model,
    baseURL: ep.baseURL,
    apiKey: f.apiKey !== undefined ? f.apiKey : f.keepKey ? undefined : null,
  };
  const prev = `${before.provider} / ${before.model}${before.baseURL ? ` @ ${before.baseURL}` : ""}`;
  console.log(`\n  before: ${prev}`);
  console.log(`  after:  ${providerId} / ${model} @ ${ep.baseURL}`);
  if (values.apiKey === null && before.source.apiKey === "user") console.log("  api_key: removed (it was for the previous server; use --keep-key to keep it)");
  if (f.dryRun) {
    console.log("\n(dry run — nothing written)");
    return 0;
  }
  const path = saveUserConfig(values);
  console.log(`\nSaved ${path}`);
  for (const k of ["provider", "model", "baseURL"] as const) {
    if (before.source[k] === "env") console.log(`  note: OPENSEEK_${k === "baseURL" ? "BASE_URL" : k.toUpperCase()} is set in your env and still overrides the file`);
  }
  return 0;
}
