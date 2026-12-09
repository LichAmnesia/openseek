// Who writes thread titles, branch names, commit messages and review guides: the model the
// settings pick (upstream's textGenerationModelSelection, with the source-control writer and the
// review guide able to pin their own). A text generator from Settings → Text generation answers
// over its API; OpenSeek's own models answer through the openseek backend; Claude and Codex
// answer through one non-interactive run of their CLI.
import { spawn } from "node:child_process";

export type WriterRole = "text" | "sourceControl" | "reviewGuide";

interface Selection {
  readonly instanceId: string;
  readonly model: string;
}

export interface TextGenerationOptions {
  /** The current settings (wire form is fine: only selections and text generators are read). */
  readonly settings: () => Record<string, unknown>;
  /** A saved text generator's completion; throws on failure. */
  readonly generate: (id: string, model: string, prompt: string) => Promise<string>;
  /** OpenSeek's own completion; `model` undefined is its default model. */
  readonly openseek: (prompt: string, signal: AbortSignal, model?: string) => Promise<string | null>;
  /** A CLI provider instance's driver and binary, or null. */
  readonly lookup: (instanceId: string) => { driver: string; binary: string | null } | null;
  /** Runs a CLI and returns its stdout (tests swap it). */
  readonly run?: (binary: string, args: string[], signal: AbortSignal) => Promise<string>;
}

const asSelection = (value: unknown): Selection | null => {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const instanceId = typeof record.instanceId === "string" ? record.instanceId : typeof record.provider === "string" ? record.provider : null;
  return instanceId && typeof record.model === "string" ? { instanceId, model: record.model } : null;
};

function runCli(binary: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"], signal });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${binary} exited ${code}`))));
  });
}

/** The selection a role uses: its own pin, else the general text generation model. */
export function selectionFor(settings: Record<string, unknown>, role: WriterRole): Selection | null {
  const own =
    role === "sourceControl"
      ? asSelection(settings.sourceControlWriterModelSelection)
      : role === "reviewGuide"
        ? asSelection(settings.reviewGuideModelSelection)
        : null;
  return own ?? asSelection(settings.textGenerationModelSelection);
}

export function textGeneration(options: TextGenerationOptions) {
  const run = options.run ?? runCli;
  const viaCli = async (driver: string, binary: string, model: string, prompt: string, signal: AbortSignal) => {
    if (driver === "claudeAgent") {
      return run(binary, ["-p", "--output-format", "text", ...(model && model !== "default" ? ["--model", model] : []), prompt], signal);
    }
    if (driver === "codex") {
      return run(
        binary,
        ["exec", "--skip-git-repo-check", "--sandbox", "read-only", ...(model && model !== "default" ? ["-m", model] : []), prompt],
        signal,
      );
    }
    return null;
  };

  return {
    /** The reply for `prompt`, or null when the chosen writer is unavailable or fails. */
    async complete(role: WriterRole, prompt: string, signal: AbortSignal): Promise<string | null> {
      const settings = options.settings();
      const selection = selectionFor(settings, role);
      try {
        if (selection) {
          const generators = (settings.textGenerators ?? {}) as Record<string, { enabled?: boolean } | undefined>;
          const generator = generators[selection.instanceId];
          if (generator !== undefined) {
            if (generator.enabled === false) return null;
            return (await options.generate(selection.instanceId, selection.model, prompt)).trim() || null;
          }
          const cli = options.lookup(selection.instanceId);
          if (cli?.binary) {
            const text = await viaCli(cli.driver, cli.binary, selection.model, prompt, signal);
            if (text !== null) return text.trim() || null;
          }
          if (selection.instanceId === "openseek") {
            return await options.openseek(prompt, signal, selection.model === "default" ? undefined : selection.model);
          }
        }
        // Nothing usable chosen: OpenSeek's default model writes it.
        return await options.openseek(prompt, signal);
      } catch {
        return null;
      }
    },
  };
}
