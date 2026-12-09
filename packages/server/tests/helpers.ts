import type { LLMProvider, ProviderCapability } from "@openseek/provider";
import { createMockModel, type MockChunk, textChunks } from "../../session/src/mock-provider.ts";
import type { AgentConfig } from "../src/types.ts";

const CAP = {
  contextWindow: 100_000,
  maxOutput: 1_000,
  supportsThinking: false,
  supportsCacheControl: false,
  supportsToolUse: true,
  payloadMode: "chat-completions",
  requiresReasoningReplay: false,
} as ProviderCapability;

export interface MockAgent {
  agent: AgentConfig;
  promptLog: () => unknown[];
  models: string[];
}

/** Provider over the session mock model; phases[N] answers the Nth model call, an Error phase throws. */
export function mockAgent(phases: Array<MockChunk[] | Error>, over: Partial<AgentConfig> = {}): MockAgent {
  // Error phases throw before reaching the mock, so its cursor only counts real ones.
  const handle = createMockModel({ phases: phases.filter((p) => !(p instanceof Error)).map((chunks) => ({ chunks: chunks as MockChunk[] })) });
  // biome-ignore lint/suspicious/noExplicitAny: the mock model is a structural SDK object.
  const base = handle.model as any;
  let n = 0;
  const model = {
    ...base,
    // biome-ignore lint/suspicious/noExplicitAny: forwarding SDK call options.
    async doStream(o: any) {
      const p = phases[n];
      n += 1;
      if (p instanceof Error) throw p;
      return base.doStream(o);
    },
  };
  const models: string[] = [];
  const provider = {
    id: "mock",
    protocol: "openai-compat",
    defaultModel: "m",
    createClient: (m: string) => {
      models.push(m);
      return model;
    },
    capability: () => CAP,
  } as unknown as LLMProvider;
  return {
    agent: { provider, model: "m", tools: new Map(), cwd: process.cwd(), ...over },
    promptLog: () => handle.promptLog(),
    models,
  };
}

export const reply = (text: string) => textChunks(text);

export interface SseEvent {
  event: string;
  data: string;
}

export function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .map((block) => block.split("\n").filter((l) => !l.startsWith(":")))
    .filter((lines) => lines.length > 0 && lines.some((l) => l.startsWith("event:")))
    .map((lines) => ({
      event: (lines.find((l) => l.startsWith("event:")) ?? "").slice(6).trim(),
      data: lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n"),
    }));
}

export const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
