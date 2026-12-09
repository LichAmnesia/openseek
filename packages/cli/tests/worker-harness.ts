// Shared doubles for worker tests: a scripted provider that records every
// prompt it was sent, plus small stub tools.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { LLMProvider, OpenSeekMessage, ProviderCapability } from "@openseek/provider";
import type { AnyTool, ToolContext } from "@openseek/tool";
import { createMockModel, toolCallChunks } from "../../session/src/mock-provider.ts";
import type { WorkerClock } from "../src/agent/deadline.ts";
import type { AgentStore } from "../src/agent/store.ts";
import type { WorkerDeps } from "../src/agent/worker.ts";

export const CAP: ProviderCapability = {
  contextWindow: 8192,
  maxOutput: 1024,
  supportsThinking: false,
  supportsCacheControl: false,
  supportsToolUse: true,
  payloadMode: "chat-completions",
  requiresReasoningReplay: false,
};

// biome-ignore lint/suspicious/noExplicitAny: mock chunk scripts are structurally typed.
export type Phase = { chunks: any[]; before?: () => void | Promise<void> } | { error: Error; before?: () => void | Promise<void> };

export type ScriptedProvider = LLMProvider & { calls: () => number; prompts: unknown[] };

/**
 * Provider whose Nth request follows phases[N] (or asks `phases(prompt, N)`,
 * for scripts that depend on what was sent); `error` phases throw. Every prompt
 * is recorded, including those of failing requests.
 */
export function scriptedProvider(phases: Phase[] | ((prompt: unknown, n: number) => Phase), cap: ProviderCapability = CAP): ScriptedProvider {
  let n = 0;
  const prompts: unknown[] = [];
  const model = {
    // biome-ignore lint/suspicious/noExplicitAny: the mock model is a structural SDK object.
    ...(createMockModel({ phases: [] }).model as any),
    // biome-ignore lint/suspicious/noExplicitAny: forwarding SDK call options.
    async doStream(o: any) {
      prompts.push(o.prompt);
      const p = typeof phases === "function" ? phases(o.prompt, n) : phases[n];
      n += 1;
      await p?.before?.();
      if (p && "error" in p) throw p.error;
      // biome-ignore lint/suspicious/noExplicitAny: same structural SDK object.
      return (createMockModel({ phases: [{ chunks: p?.chunks ?? [] }] }).model as any).doStream(o);
    },
  };
  return {
    id: "mock",
    protocol: "openai-compat",
    defaultModel: "m",
    createClient: () => model,
    capability: () => cap,
    calls: () => n,
    prompts,
  } as unknown as ScriptedProvider;
}

export const submit = (status = "done", summary = "all good") => toolCallChunks("submit_result", { status, summary }, "sr-1");

export function workerDeps(store: AgentStore, provider: LLMProvider, extra: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    store,
    provider,
    model: "m",
    tools: new Map(),
    osp: null,
    backoffMs: [0, 0, 0],
    sleep: async () => {},
    initialMessages: (r) => [{ role: "user", content: [{ type: "text", text: r.prompt }] } as OpenSeekMessage],
    ...extra,
  };
}

/** `write` stub that really writes under `root`, so "disk changed" is observable. */
export function writeTool(root: string): AnyTool {
  return {
    name: "write",
    description: "write a file",
    inputSchema: z.object({ path: z.string(), content: z.string() }),
    permission: "auto",
    async call(i: { path: string; content: string }) {
      const abs = join(root, i.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, i.content);
      return { kind: "text", text: `wrote ${i.path}` };
    },
  } as unknown as AnyTool;
}

/** Deterministic clock: `advance` fires due timers in order, at their due time. */
export class FakeClock implements WorkerClock {
  t = 1_000_000;
  private timers: Array<{ at: number; fn: () => void }> = [];
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = target;
  }
}

/** Stub tool with a scripted body. */
export function stubTool(name: string, call: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown> | unknown): AnyTool {
  return {
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    permission: "auto",
    call,
  } as unknown as AnyTool;
}
