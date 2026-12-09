// Hono app factory for the headless HTTP/SSE server (G6.1).
//
// Routes:
//   POST   /v1/threads                   create thread
//   GET    /v1/threads/:id               read thread
//   DELETE /v1/threads/:id               drop thread
//   POST   /v1/threads/:id/messages      run an agent turn → SSE stream
//   GET    /v1/usage?group_by=...        usage aggregation from sqlite
//   GET    /healthz                      liveness probe
//
// Threads persist through a ThreadStore (SQLite by default, see
// thread-store.ts) so a server restart keeps them. Persistent usage history sits in the existing tool sqlite-store under the
// `task` namespace — `task_create` already writes there per turn so we just
// aggregate.

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  getDefaultTaskStore,
  type TaskStore,
} from "@openseek/tool";
import {
  isLoopbackHostname,
  resolveServerConfig,
  type ServerConfig,
  type ThreadRecord,
  type UsageBucket,
  type UsageGroupBy,
  type UsageResponse,
} from "./types.ts";
import { createThreadStore, type ThreadStore } from "./thread-store.ts";
import { parseTurnRequest, runThreadTurn } from "./turn.ts";

const ALLOWED_GROUP_BY: UsageGroupBy[] = ["day", "model", "provider", "thread"];

export interface AppDeps {
  /** Override store for tests (defaults to the singleton sqlite store). */
  taskStore?: TaskStore;
  /** Inject id generator for deterministic tests. */
  idGen?: () => string;
  /** Override thread store (tests). */
  threadStore?: ThreadStore;
  /** SSE keep-alive period (tests). */
  heartbeatMs?: number;
}

const DEFAULT_HEARTBEAT_MS = 15_000;

export function createApp(cfg: ServerConfig = {}, deps: AppDeps = {}): Hono {
  const threads = deps.threadStore ?? createThreadStore(cfg.threadsDb);
  const taskStore = deps.taskStore ?? cfg.taskStore ?? getDefaultTaskStore();
  const corsOrigins = resolveServerConfig(cfg).corsOrigins;
  const idGen = deps.idGen ?? defaultThreadId;
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  /** Threads with a turn in flight; a second one would interleave their history. */
  const busy = new Set<string>();

  const app = new Hono();

  // ---- CORS preflight + headers --------------------------------------------
  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin") ?? "";
    const allow = pickAllowed(origin, corsOrigins);
    if (allow) c.header("Access-Control-Allow-Origin", allow);
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    await next();
  });

  // CORS only stops a browser reading the reply, and these routes can run tools,
  // so refuse foreign pages (Origin) and DNS rebinding (Host) before doing anything.
  app.use("/v1/*", async (c, next) => {
    if (cfg.authToken && !tokenMatches(c.req.header("Authorization"), cfg.authToken)) {
      return c.json({ error: "missing or invalid bearer token" }, 401);
    }
    if (cfg.agent) {
      const origin = c.req.header("Origin");
      if (origin && !pickAllowed(origin, corsOrigins)) return c.json({ error: `origin not allowed: ${origin}` }, 403);
      if (!cfg.authToken && !isLoopbackHostname(new URL(c.req.url).hostname)) {
        return c.json({ error: "without a token this API only answers on a loopback host" }, 403);
      }
    }
    await next();
  });

  app.get("/healthz", (c) => c.json({ ok: true, ts: new Date().toISOString() }));

  app.post("/v1/threads", (c) => {
    const id = idGen();
    const record: ThreadRecord = {
      id,
      createdAt: new Date().toISOString(),
      messages: [],
      usage: { totalIn: 0, totalOut: 0, cacheCreation: 0, cacheRead: 0 },
    };
    threads.save(record);
    return c.json({ threadId: id, createdAt: record.createdAt }, 201);
  });

  app.get("/v1/threads/:id", (c) => {
    const t = threads.get(c.req.param("id"));
    if (!t) return c.json({ error: "thread not found" }, 404);
    return c.json(t);
  });

  app.delete("/v1/threads/:id", (c) => {
    const ok = threads.delete(c.req.param("id"));
    return c.json({ deleted: ok }, ok ? 200 : 404);
  });

  app.post("/v1/threads/:id/messages", async (c) => {
    const id = c.req.param("id");
    const t = threads.get(id);
    if (!t) return c.json({ error: "thread not found" }, 404);
    const agent = cfg.agent;
    if (!agent) return c.json({ error: `agent not configured${cfg.agentUnavailable ? `: ${cfg.agentUnavailable}` : ""}` }, 503);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const req = parseTurnRequest(body, agent);
    if ("error" in req) return c.json({ error: req.error }, 400);
    if (busy.has(id)) return c.json({ error: "a turn is already running on this thread" }, 409);
    busy.add(id);

    return streamSSE(c, async (s) => {
      const ctl = new AbortController();
      s.onAbort(() => ctl.abort());
      // Comment frames: proxies and clients must not read a slow model as a dead stream.
      const heartbeat = setInterval(() => void s.write(": ping\n\n"), heartbeatMs);
      try {
        await s.writeSSE({ event: "thread.id", data: id });
        for await (const f of runThreadTurn(t, req, agent, ctl.signal, (x) => threads.save(x))) {
          await s.writeSSE(f);
        }
        await s.writeSSE({ event: "done", data: "[DONE]" });
      } finally {
        clearInterval(heartbeat);
        busy.delete(id);
      }
    });
  });

  app.get("/v1/usage", (c) => {
    const raw = c.req.query("group_by") ?? "day";
    if (!isUsageGroupBy(raw)) return c.json({ error: "invalid group_by" }, 400);
    const buckets = aggregateUsage(taskStore, raw);
    const out: UsageResponse = { groupBy: raw, buckets };
    return c.json(out);
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}

function defaultThreadId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `th_${Date.now().toString(36)}_${rand}`;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return given.length === want.length && timingSafeEqual(given, want);
}

function isUsageGroupBy(s: string): s is UsageGroupBy {
  return (ALLOWED_GROUP_BY as string[]).includes(s);
}

function pickAllowed(origin: string, allowed: string[]): string | null {
  if (allowed.includes("*")) return "*";
  if (origin && allowed.includes(origin)) return origin;
  return null;
}

function aggregateUsage(store: TaskStore, groupBy: UsageGroupBy): UsageBucket[] {
  const tasks = store.listTasks({ limit: 1000 });
  const map = new Map<string, UsageBucket>();
  for (const t of tasks) {
    const meta = t.meta;
    const tIn = numberFromMeta(meta.totalIn);
    const tOut = numberFromMeta(meta.totalOut);
    const key = bucketKey(t, groupBy);
    const cur = map.get(key) ?? { key, totalIn: 0, totalOut: 0, count: 0 };
    cur.totalIn += tIn;
    cur.totalOut += tOut;
    cur.count += 1;
    map.set(key, cur);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function bucketKey(t: { meta: Record<string, string>; id: string; createdAt: number }, g: UsageGroupBy): string {
  if (g === "day") return new Date(t.createdAt).toISOString().slice(0, 10);
  if (g === "model") return t.meta.model ?? "unknown";
  if (g === "provider") return t.meta.provider ?? "unknown";
  return t.meta.threadId ?? t.id;
}

function numberFromMeta(v: string | undefined): number {
  if (!v) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
