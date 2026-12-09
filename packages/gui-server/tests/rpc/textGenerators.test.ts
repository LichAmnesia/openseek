import { expect, test } from "bun:test";

import { SECRET_REDACTED } from "../../src/rpc/fieldSecrets.ts";
import { textGenerators, type TextGeneratorConfig } from "../../src/rpc/textGenerators.ts";

type Call = { url: string; headers: Record<string, string>; body?: unknown };

function fakeFetch(reply: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetcher = (async (input: URL, init: RequestInit) => {
    const call: Call = {
      url: String(input),
      headers: (init.headers ?? {}) as Record<string, string>,
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    expect(init.redirect).toBe("error");
    const { status = 200, body } = reply(call);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const saved: TextGeneratorConfig = {
  kind: "openaiCompatible",
  baseUrl: "https://llm.example/v1/",
  apiKey: "sk-saved",
  enabled: true,
};

test("lists OpenAI-compatible models with the saved key and caches the list", async () => {
  const { calls, fetcher } = fakeFetch(() => ({ body: { data: [{ id: "zeta" }, { id: "alpha-mini", name: "Alpha" }] } }));
  const generators = textGenerators((id) => (id === "local" ? saved : undefined), fetcher);
  const result = await generators.listModels({ id: "local" });
  expect(result.models).toEqual([
    { id: "alpha-mini", name: "Alpha" },
    { id: "zeta", name: "zeta" },
  ]);
  expect(calls[0]).toMatchObject({ url: "https://llm.example/v1/models", headers: { authorization: "Bearer sk-saved" } });
  await generators.listModels({ id: "local" });
  expect(calls).toHaveLength(1);
  await generators.listModels({ id: "local", refresh: true });
  expect(calls).toHaveLength(2);
});

test("a redacted key is sent only to the address it was saved for", async () => {
  const { calls, fetcher } = fakeFetch(() => ({ body: { data: [] } }));
  const generators = textGenerators(() => saved, fetcher);
  await generators.listModels({ id: "local", config: { ...saved, apiKey: SECRET_REDACTED } });
  expect(calls[0]!.headers.authorization).toBe("Bearer sk-saved");
  await generators.listModels({ id: "local", config: { ...saved, baseUrl: "https://evil.example/v1", apiKey: SECRET_REDACTED } });
  expect(calls[1]!.headers.authorization).toBeUndefined();
});

test("Anthropic lists every page and Test sends one small request", async () => {
  const { calls, fetcher } = fakeFetch((call) =>
    call.url.includes("/messages")
      ? { body: { content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" } }
      : call.url.includes("after_id")
        ? { body: { data: [{ id: "claude-haiku", display_name: "Haiku" }], has_more: false } }
        : { body: { data: [{ id: "claude-opus", display_name: "Opus" }], has_more: true, last_id: "claude-opus" } },
  );
  const generators = textGenerators(() => undefined, fetcher);
  const result = await generators.listModels({
    id: "anthropic",
    config: { kind: "anthropic", baseUrl: "https://api.anthropic.example/v1", apiKey: "key", enabled: true },
    test: true,
  });
  expect(result).toEqual({
    models: [
      { id: "claude-haiku", name: "Haiku" },
      { id: "claude-opus", name: "Opus" },
    ],
    testedModel: "claude-haiku",
  });
  expect(calls[0]!.headers).toMatchObject({ "x-api-key": "key", "anthropic-version": "2023-06-01" });
  expect(calls[2]!.body).toMatchObject({ model: "claude-haiku", messages: [{ role: "user", content: "Reply with OK." }] });
});

test("API errors read as the person who set it up would want", async () => {
  const { fetcher } = fakeFetch(() => ({ status: 401, body: { error: { message: "bad key" } } }));
  const generators = textGenerators(() => ({ ...saved, label: "Lab vLLM" }), fetcher);
  await expect(generators.listModels({ id: "local" })).rejects.toMatchObject({
    _tag: "TextGeneratorError",
    detail: "Lab vLLM rejected the API key: bad key",
  });
  await expect(textGenerators(() => undefined, fetcher).listModels({ id: "gone" })).rejects.toMatchObject({
    detail: "That text generator no longer exists.",
  });
});
