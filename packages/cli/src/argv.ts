// Minimal argv parser. We avoid yargs/commander to keep bundle small.

export interface ParsedArgv {
  /** One-shot prompt (-p flag). When set, run a single turn and exit. */
  prompt?: string;
  /** True when `prompt` came from a bare positional (not -p / --prompt). */
  promptFromPositional?: boolean;
  /** Bare positionals after the prompt (normally a mistyped subcommand). */
  extraPositionals?: string[];
  /**
   * One-shot output format (`--format`, alias `--json`). "text" (default)
   * streams human-readable output to stdout; "json" emits one NDJSON event
   * per line so headless callers (e.g. the HiveDesk daemon) can parse the
   * stream deterministically. Only affects one-shot (`-p`) runs.
   */
  format: "text" | "json";
  /** --provider override. */
  provider?: string;
  /** --model override. */
  model?: string;
  /** --version short-circuit. */
  version: boolean;
  /** --help short-circuit. */
  help: boolean;
  /**
   * Subcommand. Phase 3 adds `setup` (always-run wizard) and `model`
   * (jump straight to model picker). `serve` predates v0.6. `doctor`
   * prints the resolved config + per-field source.
   */
  subcommand?: "setup" | "model" | "serve" | "doctor";
  /** Boot the headless HTTP/SSE server when subcommand=serve. */
  serveHttp: boolean;
  /** Browser origins allowed to call the HTTP API (`--cors a,b`). */
  cors?: string[];
  /** Custom port (`--port`). */
  port?: number;
  /** Custom bind host (`--host`). */
  host?: string;
  /** Skip the first-run wizard (debug / scripted runs). */
  noSetup: boolean;
  /**
   * Max agent tool-steps for a one-shot run (`--max-steps`). One-shot runs
   * default higher than the interactive session cap (12) because a `-p`
   * task must finish in a single invocation — long workflows routinely
   * need dozens of tool calls.
   */
  maxSteps?: number;
}

export function parseArgv(argv: string[]): ParsedArgv {
  const out: ParsedArgv = { version: false, help: false, serveHttp: false, noSetup: false, format: "text" };
  let i = 0;
  const head = argv[0];
  if (head === "serve" || head === "setup" || head === "model" || head === "doctor") {
    out.subcommand = head;
    i = 1;
  }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === "--version" || a === "-v") {
      out.version = true;
    } else if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--http") {
      out.serveHttp = true;
    } else if (a === "--no-setup") {
      out.noSetup = true;
    } else if (a === "--port") {
      const next = argv[i + 1];
      if (next !== undefined) out.port = Number(next);
      i++;
    } else if (a === "--host") {
      out.host = argv[i + 1];
      i++;
    } else if (a === "--cors") {
      out.cors = (argv[i + 1] ?? "").split(",").map((o) => o.trim()).filter(Boolean);
      i++;
    } else if (a === "-p" || a === "--prompt") {
      out.prompt = argv[i + 1];
      i++;
    } else if (a === "--provider") {
      out.provider = argv[i + 1];
      i++;
    } else if (a === "--model") {
      out.model = argv[i + 1];
      i++;
    } else if (a === "--max-steps") {
      const next = argv[i + 1];
      if (next !== undefined) {
        const n = Number(next);
        if (Number.isInteger(n) && n > 0) out.maxSteps = n;
      }
      i++;
    } else if (a === "--format") {
      const next = argv[i + 1];
      if (next === "json" || next === "text") out.format = next;
      i++;
    } else if (a === "--json") {
      out.format = "json";
    } else if (!a.startsWith("-") && out.prompt === undefined && out.subcommand === undefined) {
      // Trailing positional treated as one-shot prompt.
      out.prompt = a;
      out.promptFromPositional = true;
    } else if (!a.startsWith("-") && out.subcommand === undefined) {
      out.extraPositionals = [...(out.extraPositionals ?? []), a];
    }
  }
  return out;
}

/** Subcommands routed before/inside the parser — used for typo detection. */
export const KNOWN_SUBCOMMANDS = ["agent", "fleet", "gui", "local", "serve", "setup", "model", "doctor", "acp"] as const;

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] ?? 0;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j] ?? 0;
      dp[j] = Math.min((dp[j] ?? 0) + 1, (dp[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length] ?? 0;
}

/**
 * A bare (unquoted, non `-p`) positional becomes a one-shot prompt that runs
 * an autonomous agent with tools. Refuse the shapes that are almost always a
 * mistyped or unsupported subcommand instead of a prompt:
 *   * extra bare words after it (`openseek flet up x` — the rest would be dropped)
 *   * a single word within edit distance 2 of a known subcommand
 * Returns an error message, or null when the prompt looks intentional.
 */
export function suspiciousPrompt(args: ParsedArgv): string | null {
  if (!args.promptFromPositional || args.prompt === undefined) return null;
  const word = args.prompt.trim();
  if (args.extraPositionals?.length) {
    return `unexpected arguments after "${word}": ${args.extraPositionals.join(" ")}
` +
      `Unknown command? Quote the whole prompt, or use -p "…". Commands: ${KNOWN_SUBCOMMANDS.join(", ")}`;
  }
  if (/^[a-z-]+$/.test(word)) {
    const near = KNOWN_SUBCOMMANDS.find((c) => c !== word && editDistance(word, c) <= 2);
    if (near) return `"${word}" looks like a mistyped command — did you mean \`openseek ${near}\`? (use -p "${word}" to send it as a prompt)`;
  }
  return null;
}

export const HELP_TEXT = `OpenSeek — terminal coding agent

Usage:
  openseek                    Launch interactive TUI
  openseek "your prompt"      One-shot mode (no TUI)
  openseek -p "your prompt"   Same as above
  openseek setup              Run the onboarding wizard and save to config.toml
  openseek model              Jump to the model picker only
  openseek doctor             Print resolved config + per-field source layer
  openseek serve --http       Start HTTP/SSE API server (v0.6)
  openseek local [url]        Find a local model server (vLLM/Ollama/LM Studio/…), test it, save config
  openseek agent <cmd>        Background workers: run/list/status/wait/result/tail/send/cancel
  openseek fleet <cmd>        Pipelines of jobs × stages on workers: up/status/holds/act/pause/reload
  openseek acp                Agent Client Protocol on stdio (add to T3 Code / Zed as a local ACP command)

Options:
  --provider <id>    Provider override (default: deepseek)
  --model <id>       Model override (default: deepseek-v4-flash)
  --http             (with serve) bind HTTP/SSE server
  --port <n>         (with serve) listen port (default: 7117)
  --host <h>         (with serve) bind host (default: 127.0.0.1); non-loopback needs OPENSEEK_SERVER_TOKEN
  --cors <a,b>       (with serve) browser origins allowed to call the API (default: none)
  -p, --prompt       One-shot prompt
  --format <fmt>     (one-shot) output format: text (default) | json (NDJSON)
  --json             (one-shot) shorthand for --format json
  --max-steps <n>    (one-shot) max agent tool-steps (default: 100)
  --no-setup         Skip the first-run onboarding wizard
  -v, --version      Print version
  -h, --help         Print this help

Slash commands (inside the TUI):
  /model             Switch the active model
  /provider          Switch provider (and re-pick model)
  /clear             Clear the transcript
  /help              Show slash-command help
  /quit (or /exit)   Exit OpenSeek

Configure (precedence: env > project > user > default):
  1. env       OPENSEEK_PROVIDER / OPENSEEK_MODEL / OPENSEEK_API_KEY / OPENSEEK_BASE_URL
  2. project   <workspace>/.openseek/config.toml  (model only — secrets ignored)
  3. user      ~/.openseek/config.toml
  4. default   built-in fallbacks
  Run 'openseek doctor' to see where each value resolved from.

Custom / self-hosted LLM (any OpenAI-compat server — llama-server, LM Studio, …):
  ~/.openseek/config.toml:
    provider = "custom"
    model    = "<model-id>"            # e.g. qwen3.6-35b-a3b
    base_url = "http://host:8080/v1"   # required for provider "custom"
    api_key  = "..."                   # optional — most local servers skip auth

Docs:
  https://github.com/LichAmnesia/openseek
`;
