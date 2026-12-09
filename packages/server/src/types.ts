// HTTP/SSE server types (G6.1).
//
// `ServerConfig` is the public configuration surface. We keep the shape tiny
// so callers can invoke `startServer({ port: 7117 })` without ceremony — the
// rest of the knobs are filled in from sensible defaults.

import type { LLMProvider, OpenSeekMessage } from "@openseek/provider";
import type { ToolPolicy } from "@openseek/session";
import type { AnyTool, TaskStore } from "@openseek/tool";

/** What `POST /v1/threads/:id/messages` runs a turn with. */
export interface AgentConfig {
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  baseURL?: string;
  tools: Map<string, AnyTool>;
  /** Working directory for tools; also the write root of the default policy. */
  cwd: string;
  maxSteps?: number;
  /** Leading system texts, sent on every turn and not stored on the thread. */
  system?: string[];
  /** Default: writes inside cwd only + the command rules (see defaultThreadPolicy). */
  toolPolicy?: ToolPolicy;
}

export interface ServerConfig {
  /** TCP port to bind. Default 7117. */
  port?: number;
  /** Bind host. Default "127.0.0.1". */
  host?: string;
  /**
   * Allowed CORS origins. Use `["*"]` for any. Default `["*"]`, but `[]` when
   * `agent` is set: any page in a browser could otherwise run tools here.
   */
  corsOrigins?: string[];
  /**
   * Optional task-store override (tests pass `:memory:` stores so the usage
   * endpoint reads from an isolated DB).
   */
  taskStore?: TaskStore;
  /**
   * Thread persistence. Path to a SQLite file (default
   * `$OPENSEEK_THREADS_DB` or `~/.openseek/threads.sqlite`), or ":memory:".
   */
  threadsDb?: string;
  /** Enables agent turns. Without it `/messages` answers 503. */
  agent?: AgentConfig;
  /** Why `agent` is absent (e.g. no API key); returned in the 503. */
  agentUnavailable?: string;
  /** When set, `/v1/*` requires `Authorization: Bearer <token>`. */
  authToken?: string;
}

export interface ResolvedServerConfig {
  port: number;
  host: string;
  corsOrigins: string[];
}

export interface ThreadRecord {
  id: string;
  /** ISO timestamp the thread was created. */
  createdAt: string;
  /** Cumulative messages submitted via `POST /v1/threads/:id/messages`. */
  messages: ThreadMessage[];
  /** Provider wire history (tool calls and results included) replayed on the next turn. */
  wire?: OpenSeekMessage[];
  /** Cumulative usage; mutated as the underlying agent reports usage events. */
  usage: ThreadUsage;
}

export interface ThreadMessage {
  role: "user" | "assistant" | "system";
  text: string;
  /** ISO timestamp. */
  at: string;
}

export interface ThreadUsage {
  totalIn: number;
  totalOut: number;
  cacheCreation: number;
  cacheRead: number;
}

export type UsageGroupBy = "day" | "model" | "provider" | "thread";

export interface UsageBucket {
  /** Bucket key — date / model / provider / thread id depending on grouping. */
  key: string;
  totalIn: number;
  totalOut: number;
  count: number;
}

export interface UsageResponse {
  groupBy: UsageGroupBy;
  buckets: UsageBucket[];
}

export const DEFAULT_PORT = 7117;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CORS_ORIGINS = ["*"];

export function isLoopbackHostname(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function resolveServerConfig(cfg?: ServerConfig): ResolvedServerConfig {
  return {
    port: cfg?.port ?? DEFAULT_PORT,
    host: cfg?.host ?? DEFAULT_HOST,
    corsOrigins: cfg?.corsOrigins ?? (cfg?.agent ? [] : DEFAULT_CORS_ORIGINS),
  };
}
