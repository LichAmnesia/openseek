// Text generators (Settings → Providers → Text generators): OpenAI-compatible and Anthropic
// APIs the user adds by URL and key. Lists their models for the settings dialog and, on Test,
// sends one tiny request. Behaves like T3 Code's (962ed9cb); plain fetch instead of Effect.
import { TextGeneratorError } from "@openseek-gui/contracts";

import { SECRET_REDACTED } from "./fieldSecrets.ts";

export interface TextGeneratorConfig {
  readonly kind: "openaiCompatible" | "anthropic";
  readonly label?: string;
  readonly baseUrl: string;
  readonly apiKey: unknown;
  readonly enabled: boolean;
}

export interface TextGeneratorModel {
  readonly id: string;
  readonly name: string;
}

export interface ListModelsInput {
  readonly id: string;
  readonly config?: TextGeneratorConfig;
  readonly refresh?: boolean;
  readonly test?: boolean;
  readonly model?: string;
}

const LIST_TIMEOUT_MS = 25_000;
const GENERATE_TIMEOUT_MS = 120_000;
const MAX_PAGES = 10;
const ANTHROPIC_VERSION = "2023-06-01";

const fail = (detail: string): never => {
  throw new TextGeneratorError({ detail });
};

const labelOf = (config: TextGeneratorConfig) => {
  if (config.label?.trim()) return config.label.trim();
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The text generator";
  }
};

const endpoint = (baseUrl: string, path: string) => {
  const url = new URL(baseUrl);
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url;
};

function describeStatus(label: string, status: number, message: unknown): string {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const detail = typeof message === "string" ? [...message.trim()].slice(0, 300).join("") : "";
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
}

async function sendJson(
  label: string,
  url: URL,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    // A redirect could carry the key to another origin.
    response = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return fail(`${label} took too long to respond.`);
    }
    return fail(`Couldn't reach ${label}. Check the base URL and your connection.`);
  }
  const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  if (!response.ok) {
    const error = body?.error as { message?: unknown } | undefined;
    return fail(describeStatus(label, response.status, error?.message));
  }
  if (body === undefined || typeof body !== "object" || body === null) {
    return fail(`${label} returned a reply OpenSeek couldn't read.`);
  }
  return body;
}

const readModel = (entry: unknown, nameKey: string): TextGeneratorModel | undefined => {
  if (entry === null || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) return undefined;
  const name = typeof record[nameKey] === "string" ? (record[nameKey] as string).trim() : "";
  return { id, name: name || id };
};

const sorted = (models: TextGeneratorModel[]) => models.sort((a, b) => a.id.localeCompare(b.id));

interface Connection {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly label: string;
}

const openAIHeaders = (c: Connection): Record<string, string> =>
  c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {};
const anthropicHeaders = (c: Connection): Record<string, string> => ({
  "anthropic-version": ANTHROPIC_VERSION,
  ...(c.apiKey ? { "x-api-key": c.apiKey } : {}),
});

const DRIVERS = {
  openaiCompatible: {
    async listModels(c: Connection, fetcher: typeof fetch) {
      const body = await sendJson(c.label, endpoint(c.baseUrl, "/models"), { headers: openAIHeaders(c) }, LIST_TIMEOUT_MS, fetcher);
      const data = Array.isArray(body.data) ? body.data : fail(`${c.label} returned a reply OpenSeek couldn't read.`);
      return sorted(data.flatMap((entry) => readModel(entry, "name") ?? []));
    },
    async generate(c: Connection, model: string, prompt: string, fetcher: typeof fetch) {
      const body = await sendJson(
        c.label,
        endpoint(c.baseUrl, "/chat/completions"),
        {
          method: "POST",
          headers: { "content-type": "application/json", ...openAIHeaders(c) },
          body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }),
        },
        GENERATE_TIMEOUT_MS,
        fetcher,
      );
      const choice = (body.choices as Array<{ finish_reason?: string | null; message?: { content?: string | null } }> | undefined)?.[0];
      if (choice?.finish_reason === "length") fail(`${c.label} reached its output limit.`);
      const text = choice?.message?.content?.trim();
      return text || fail(`${c.label} returned no text.`);
    },
  },
  anthropic: {
    async listModels(c: Connection, fetcher: typeof fetch) {
      const models: TextGeneratorModel[] = [];
      let after: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const url = endpoint(c.baseUrl, "/models");
        url.searchParams.set("limit", "1000");
        if (after) url.searchParams.set("after_id", after);
        const body = await sendJson(c.label, url, { headers: anthropicHeaders(c) }, LIST_TIMEOUT_MS, fetcher);
        const data = Array.isArray(body.data) ? body.data : fail(`${c.label} returned a reply OpenSeek couldn't read.`);
        models.push(...data.flatMap((entry) => readModel(entry, "display_name") ?? []));
        if (body.has_more !== true || typeof body.last_id !== "string") break;
        after = body.last_id;
      }
      return sorted(models);
    },
    async generate(c: Connection, model: string, prompt: string, fetcher: typeof fetch) {
      const body = await sendJson(
        c.label,
        endpoint(c.baseUrl, "/messages"),
        {
          method: "POST",
          headers: { "content-type": "application/json", ...anthropicHeaders(c) },
          body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: "user", content: prompt }] }),
        },
        GENERATE_TIMEOUT_MS,
        fetcher,
      );
      if (body.stop_reason === "max_tokens") fail(`${c.label} reached its output limit.`);
      const content = Array.isArray(body.content) ? (body.content as Array<{ type?: string; text?: string }>) : [];
      const text = content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("")
        .trim();
      return text || fail(`${c.label} returned no text.`);
    },
  },
} as const;

/**
 * Lists a text generator's models. `saved` reads the stored config with its key filled in.
 * Unsaved settings and tests always reach the API; otherwise a list is cached per config.
 */
export function textGenerators(
  saved: (id: string) => TextGeneratorConfig | undefined,
  fetcher: typeof fetch = fetch,
) {
  const cache = new Map<string, { key: string; models: TextGeneratorModel[] }>();
  return {
    async listModels(input: ListModelsInput): Promise<{ models: TextGeneratorModel[]; testedModel?: string }> {
      const stored = saved(input.id);
      const config =
        input.config === undefined
          ? stored
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              { ...input.config, apiKey: stored?.baseUrl === input.config.baseUrl ? stored.apiKey : "" }
            : input.config;
      if (config === undefined) return fail("That text generator no longer exists.");
      if (typeof config.apiKey !== "string") {
        return fail(`${labelOf(config)} uses a secret provider reference, which OpenSeek can't read yet.`);
      }
      const connection: Connection = { baseUrl: config.baseUrl, apiKey: config.apiKey, label: labelOf(config) };
      const driver = DRIVERS[config.kind] ?? fail(`Unknown text generator kind ${String(config.kind)}.`);
      const key = JSON.stringify([config.kind, config.baseUrl, config.apiKey]);
      const fresh = input.config !== undefined || input.test === true;
      const cached = cache.get(input.id);
      if (!fresh && input.refresh !== true && cached?.key === key) return { models: cached.models };
      const models = await driver.listModels(connection, fetcher);
      if (input.test === true) {
        // Some APIs list models without checking the key; one tiny request does.
        const model =
          input.model ?? (models.find((candidate) => /haiku|mini|flash|nano/i.test(candidate.id)) ?? models[0])?.id;
        if (model === undefined) return fail(`${connection.label} lists no models to test with.`);
        await driver.generate(connection, model, "Reply with OK.", fetcher);
        return { models, testedModel: model };
      }
      cache.set(input.id, { key, models });
      return { models };
    },

    /** One completion from a saved, enabled text generator. */
    async generate(id: string, model: string, prompt: string): Promise<string> {
      const config = saved(id);
      if (config === undefined) return fail("That text generator no longer exists.");
      if (typeof config.apiKey !== "string") {
        return fail(`${labelOf(config)} uses a secret provider reference, which OpenSeek can't read yet.`);
      }
      const driver = DRIVERS[config.kind] ?? fail(`Unknown text generator kind ${String(config.kind)}.`);
      return driver.generate({ baseUrl: config.baseUrl, apiKey: config.apiKey, label: labelOf(config) }, model, prompt, fetcher);
    },
  };
}
