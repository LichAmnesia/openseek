// Boot a real HTTP server (Bun.serve) using the Hono app.
//
// Surface is intentionally tiny — `startServer` returns a `stop()` so callers
// (cli, tests) can shut it down deterministically. We avoid binding ports in
// unit tests; instead use `app.fetch(req)` directly via `createApp`.

import { createApp } from "./app.ts";
import { isLoopbackHostname, resolveServerConfig, type ServerConfig } from "./types.ts";

export interface ServerHandle {
  /** Resolved port the server is listening on (after bind). */
  port: number;
  host: string;
  /** Stop the server and resolve when the underlying socket closes. */
  stop: () => Promise<void>;
}

/** Why this config must not start: anyone who can reach it could run tools on this machine. */
export function exposureError(cfg: ServerConfig): string | null {
  if (!cfg.agent || cfg.authToken) return null;
  const { host, corsOrigins } = resolveServerConfig(cfg);
  if (!isLoopbackHostname(host)) return `refusing to bind ${host} without a token: this API runs tools. Set OPENSEEK_SERVER_TOKEN.`;
  if (corsOrigins.includes("*")) return "refusing CORS origin '*' without a token: any web page could run tools. Set OPENSEEK_SERVER_TOKEN or list origins.";
  return null;
}

/** Throws when exposureError() objects. */
export function startServer(cfg: ServerConfig = {}): ServerHandle {
  const exposure = exposureError(cfg);
  if (exposure) throw new Error(exposure);
  const resolved = resolveServerConfig(cfg);
  const app = createApp(cfg);

  const server = Bun.serve({
    port: resolved.port,
    hostname: resolved.host,
    fetch: (req: Request) => app.fetch(req),
    // Bun closes a socket after 10 s without bytes by default, and a queued
    // model takes longer than that to answer. The SSE heartbeat is for proxies.
    idleTimeout: 0,
  });

  return {
    port: server.port ?? resolved.port,
    host: resolved.host,
    stop: async () => {
      server.stop(true);
    },
  };
}
