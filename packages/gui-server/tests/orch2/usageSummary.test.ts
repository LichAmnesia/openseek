import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OrchStore } from "../../src/orch2/store.ts";
import { parseClaudeLine, parseCodexRollout, UsageService } from "../../src/orch2/usageSummary.ts";

const home = mkdtempSync(join(tmpdir(), "openseek-usage-"));
const claudeDir = join(home, ".claude", "projects", "-demo");
const codexDir = join(home, ".codex", "sessions", "2026", "12", "08");
mkdirSync(claudeDir, { recursive: true });
mkdirSync(codexDir, { recursive: true });

const claudeLine = (id: string, output: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-08T10:00:00.000Z",
    sessionId: "s1",
    requestId: "r1",
    message: {
      id,
      model: "claude-test",
      content: [{ type: "text", text: "never stored" }],
      usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: output },
    },
  });
writeFileSync(
  join(claudeDir, "s1.jsonl"),
  [claudeLine("m1", 1), claudeLine("m1", 20), JSON.stringify({ type: "user", message: { content: "hi" } })].join("\n"),
);
const codex = [
  { timestamp: "2026-12-08T11:00:00.000Z", type: "session_meta", payload: { id: "c1" } },
  { timestamp: "2026-12-08T11:00:01.000Z", type: "turn_context", payload: { model: "gpt-test" } },
  {
    timestamp: "2026-12-08T11:00:02.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 50, cached_input_tokens: 30, output_tokens: 7, reasoning_output_tokens: 3, total_tokens: 57 },
        total_token_usage: { input_tokens: 50, cached_input_tokens: 30, output_tokens: 7, reasoning_output_tokens: 3, total_tokens: 57 },
      },
    },
  },
];
// The same running total again is the same request.
writeFileSync(join(codexDir, "rollout-1.jsonl"), [...codex, codex[2]].map((line) => JSON.stringify(line)).join("\n"));

const rates = {
  "claude-test": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1e-7, cache_creation_input_token_cost: 2e-6 },
};
const providers = [
  { instanceId: "claudeAgent", installed: true, enabled: true },
  { instanceId: "codex", installed: true, enabled: true },
];
const input = { sinceDay: "2026-12-01", untilDay: "2026-12-31", timeZone: "UTC" };

function service(providerInstances: Record<string, unknown>, store = new OrchStore(join(home, `${Math.random()}.sqlite`))) {
  return new UsageService({
    store,
    settings: () => ({ providerInstances }),
    providers: () => providers,
    home,
    env: {},
    fetchRates: async () => rates,
  });
}

describe("usage summary", () => {
  test("parsers keep only usage", () => {
    expect(parseClaudeLine(claudeLine("m1", 20))?.totals).toEqual({
      uncachedInputTokens: 10,
      cachedInputTokens: 100,
      cacheCreationTokens: 5,
      outputTokens: 20,
      reasoningTokens: 0,
    });
    expect(parseCodexRollout(codex.map((line) => JSON.stringify(line)).join("\n"))).toHaveLength(1);
  });

  test("asks before reading transcripts, and reads nothing until allowed", async () => {
    const summary = await service({}).summary(input);
    expect(summary.accessRequests.map((request) => request.instanceId)).toEqual(["claudeAgent", "codex"]);
    expect(summary.buckets).toEqual([]);
    const denied = await service({ claudeAgent: { usageAccess: "denied" }, codex: { usageAccess: "denied" } }).summary(input);
    expect(denied.accessRequests).toEqual([]);
    expect(denied.buckets).toEqual([]);
  });

  test("counts allowed transcripts and OpenSeek runs, priced where LiteLLM knows the model", async () => {
    const store = new OrchStore(join(home, "runs.sqlite"));
    const at = "2026-12-08T09:00:00.000Z";
    store.threads.set("t1", {
      id: "t1",
      runs: [
        {
          id: "run-1",
          threadId: "t1",
          ordinal: 1,
          providerInstanceId: "openseek",
          modelSelection: {},
          userMessageId: "m",
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          usage: { model: "qwen", uncachedInputTokens: 3, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 4, reasoningTokens: 1 },
        },
      ],
    } as never);
    const summary = await service({ claudeAgent: { usageAccess: "allowed" }, codex: { usageAccess: "allowed" } }, store).summary(input);
    const byProvider = Object.fromEntries(summary.buckets.map((bucket) => [bucket.provider, bucket]));
    // The streamed duplicate of m1 counts once, at its final usage.
    expect(byProvider.claude).toMatchObject({ day: "2026-12-08", model: "claude-test", records: 1, costSource: "modelPriced" });
    expect(byProvider.claude!.totals.outputTokens).toBe(20);
    expect(byProvider.claude!.costUsd).toBeCloseTo(10e-6 + 100e-7 + 5 * 2e-6 + 20e-5, 10);
    expect(byProvider.codex).toMatchObject({ model: "gpt-test", records: 1, costSource: "unpriced" });
    expect(byProvider.codex!.totals).toMatchObject({ uncachedInputTokens: 20, cachedInputTokens: 30, outputTokens: 7, reasoningTokens: 3 });
    expect(byProvider.openseek).toMatchObject({ model: "qwen", records: 1, sessions: 1 });
    expect(summary.pricing).toMatchObject({ source: "LiteLLM", knownModels: 1 });
    const again = await service({ claudeAgent: { usageAccess: "allowed" } }, store).summary({ ...input, ifRevision: "nope" });
    expect(again.notModified).toBeUndefined();
    const same = await service({ claudeAgent: { usageAccess: "allowed" } }, store).summary({ ...input, ifRevision: again.revision });
    expect(same).toMatchObject({ notModified: true, buckets: [] });
  });
});
