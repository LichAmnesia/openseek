import { describe, expect, test } from "bun:test";
import { normalizeBaseURL, probeEndpoint, providerForServer, scanLocalEndpoints } from "../src/local-discovery.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("normalizeBaseURL", () => {
  test.each([
    ["10.0.0.5:8000", "http://10.0.0.5:8000/v1"],
    ["http://box:8000/", "http://box:8000/v1"],
    ["http://box:8000/v1/", "http://box:8000/v1"],
    ["http://box:8002/c/tag/v1", "http://box:8002/c/tag/v1"],
    ["http://box:8000/v1/models", "http://box:8000/v1"],
    ["http://box:8000/v1/chat/completions", "http://box:8000/v1"],
    ["https://api.x.dev/v2", "https://api.x.dev/v2"],
  ])("%s → %s", (input, want) => {
    expect(normalizeBaseURL(input)).toBe(want);
  });
});

describe("probeEndpoint", () => {
  test("vLLM fingerprint + context window", async () => {
    const fetchFn = (async (url: string) => {
      expect(url).toBe("http://gpu:8000/v1/models");
      return json({ data: [{ id: "qwen38", owned_by: "vllm", max_model_len: 262144 }] });
    }) as unknown as typeof fetch;
    const r = await probeEndpoint("gpu:8000", { fetchFn });
    expect(r.ok).toBe(true);
    expect(r.server).toBe("vllm");
    expect(r.models).toEqual([{ id: "qwen38", contextWindow: 262144 }]);
    expect(providerForServer(r.server)).toBe("vllm");
  });

  test("Ollama / LM Studio / unknown map to providers", async () => {
    const mk = (owned: string) => (async () => json({ data: [{ id: "m", owned_by: owned }] })) as unknown as typeof fetch;
    expect((await probeEndpoint("h:11434", { fetchFn: mk("library") })).server).toBe("ollama");
    const lm = await probeEndpoint("h:1234", { fetchFn: mk("organization_owner") });
    expect(lm.server).toBe("lmstudio");
    expect(providerForServer(lm.server)).toBe("custom");
  });

  test("401 gets an API-key hint and is not retried", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return json({ error: "no" }, 401);
    }) as unknown as typeof fetch;
    const r = await probeEndpoint("h:8000", { fetchFn });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("API key");
    expect(calls).toBe(1);
  });

  test("connection errors retry once", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNREFUSED");
      return json({ data: [{ id: "m" }] });
    }) as unknown as typeof fetch;
    const r = await probeEndpoint("h:8000", { fetchFn });
    expect(r.ok).toBe(true);
    expect(calls).toBe(2);
  });

  test("scan returns only reachable endpoints, deduped", async () => {
    const fetchFn = (async (url: string) => {
      if (url.includes(":11434")) return json({ data: [{ id: "llama", owned_by: "library" }] });
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const found = await scanLocalEndpoints({ fetchFn, extra: ["127.0.0.1:11434"] });
    expect(found.map((f) => f.baseURL)).toEqual(["http://127.0.0.1:11434/v1"]);
  });
});
