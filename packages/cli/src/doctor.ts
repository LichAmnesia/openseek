// `openseek doctor` — print resolved config + per-field origin layer.
//
// Surfaces the precedence chain documented in @openseek/provider's
// config.ts (env > project > user > default) so users can see exactly
// where each value came from when troubleshooting.

import { LOCAL_PROVIDER_IDS, loadConfig, probeEndpoint, type ConfigSource } from "@openseek/provider";
import type { RunResult } from "./index.ts";

const SOURCE_LABEL: Record<ConfigSource, string> = {
  env: "env",
  project: "project (.openseek/config.toml)",
  user: "user (~/.openseek/config.toml)",
  default: "built-in default",
};

function maskApiKey(apiKey: string): string {
  if (apiKey === "") return "(unset)";
  if (apiKey.length <= 8) return "***";
  return `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}`;
}

function line(label: string, value: string, source: ConfigSource): string {
  return `  ${label.padEnd(10)} ${value.padEnd(30)} ← ${SOURCE_LABEL[source]}`;
}

export function runDoctor(
  workspace: string = process.cwd(),
  ioOverride?: Parameters<typeof loadConfig>[1],
): RunResult {
  const config = loadConfig(workspace, ioOverride);
  console.log("openseek doctor");
  console.log("");
  console.log("Resolved configuration:");
  console.log(line("provider", config.provider, config.source.provider));
  console.log(line("model", config.model, config.source.model));
  console.log(line("api_key", maskApiKey(config.apiKey), config.source.apiKey));
  if (config.baseURL !== undefined) {
    console.log(line("base_url", config.baseURL, config.source.baseURL ?? "default"));
  } else {
    console.log(`  ${"base_url".padEnd(10)} ${"(provider default)".padEnd(30)} ← built-in default`);
  }
  console.log("");
  console.log("Precedence (highest first):");
  console.log("  1. env       OPENSEEK_PROVIDER / OPENSEEK_MODEL / OPENSEEK_API_KEY / OPENSEEK_BASE_URL");
  console.log("  2. project   <workspace>/.openseek/config.toml  (model only — secrets ignored)");
  console.log("  3. user      ~/.openseek/config.toml");
  console.log("  4. default   built-in fallbacks");
  return { exitCode: 0 };
}

const LOCAL_DEFAULT_URLS: Record<string, string> = {
  vllm: "http://localhost:8000/v1",
  ollama: "http://localhost:11434/v1",
  sglang: "http://localhost:30000/v1",
};

/**
 * Connectivity check for self-hosted setups: is the configured endpoint up,
 * and does it actually serve the configured model? Skipped for hosted
 * providers without a base_url override. Returns false when something is off.
 */
export async function runDoctorProbe(
  workspace: string = process.cwd(),
  probe: typeof probeEndpoint = probeEndpoint,
): Promise<boolean> {
  const config = loadConfig(workspace);
  const url = config.baseURL ?? LOCAL_DEFAULT_URLS[config.provider];
  if (!url || (!config.baseURL && !LOCAL_PROVIDER_IDS.has(config.provider))) return true;
  console.log("");
  console.log("Endpoint check:");
  const r = await probe(url, { apiKey: config.apiKey || undefined, timeoutMs: 4000 });
  if (!r.ok) {
    console.log(`  ✗ ${r.baseURL} — ${r.error}`);
    console.log("    Fix: start the server, or run `openseek local <host:port>` to point at a live one.");
    return false;
  }
  console.log(`  ✓ ${r.baseURL} [${r.server}] ${r.latencyMs}ms, ${r.models.length} model(s)`);
  const ids = r.models.map((m) => m.id);
  if (ids.length > 0 && !ids.includes(config.model)) {
    console.log(`  ✗ model '${config.model}' is not served here. Available: ${ids.slice(0, 8).join(", ")}`);
    console.log("    Fix: `openseek local --model <id>` (or edit model in ~/.openseek/config.toml).");
    return false;
  }
  if (ids.length > 0) console.log(`  ✓ model '${config.model}' is served`);
  return true;
}
