// Wire-level checks against a fake OpenAI-compatible HTTP server:
//   * C1 — streamed requests ask for usage (`stream_options.include_usage`)
//   * C3 — RunOptions.extraHeaders reach the outbound request
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createOpenAICompatProvider } from "@openseek/provider";
import { runSession } from "../src/index.ts";

interface Captured {
  body: Record<string, unknown>;
  headers: Headers;
}

const captured: Captured[] = [];
let server: ReturnType<typeof Bun.serve>;

function sse(): string {
  const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "m" };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({ body: (await req.json()) as Record<string, unknown>, headers: req.headers });
      return new Response(sse(), { headers: { "content-type": "text/event-stream" } });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

describe("openai-compat wire", () => {
  test("streams request usage and forward extraHeaders", async () => {
    const provider = createOpenAICompatProvider({
      id: "wire-test",
      baseURL: `http://127.0.0.1:${server.port}/v1`,
      defaultModel: "m",
      requiresReasoningReplay: false,
    });
    let usageIn = 0;
    for await (const ev of runSession(
      {
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        mode: "agent",
        reasoningEffort: "off",
        model: "m",
        provider: "wire-test",
      },
      {
        provider,
        model: "m",
        tools: new Map(),
        capability: provider.capability("m"),
        signal: new AbortController().signal,
        apiKey: "k",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        extraHeaders: { "X-Osp-Execution-Id": "openseek:r_test" },
      },
    )) {
      if (ev.type === "turn-end") usageIn = ev.usage?.inputTokens ?? 0;
    }
    expect(captured.length).toBe(1);
    const req = captured[0];
    expect(req?.body.stream).toBe(true);
    expect(req?.body.stream_options).toEqual({ include_usage: true });
    expect(req?.headers.get("x-osp-execution-id")).toBe("openseek:r_test");
    expect(usageIn).toBe(7);
  });
});
