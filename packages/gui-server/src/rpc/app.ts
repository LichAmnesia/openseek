// The upstream-shaped OpenSeek environment: HTTP discovery and session routes, the `/ws`
// RPC socket, and the built web app, all on one origin.
import { existsSync, statSync } from "node:fs";
import { join, normalize } from "node:path";

import {
  AuthStandardClientScopes,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@openseek-gui/contracts";
import type { Server, ServerWebSocket } from "bun";

import { hostname } from "node:os";

import type { AccessStore } from "../auth/access.ts";
import { accessRoutes, isPublicPath, lanAddresses, principalOf, type Principal } from "../auth/http.ts";
import { originGuard, TAURI_ORIGINS } from "./originGuard.ts";
import {
  ALL_RPC_METHODS,
  createRpcWebSocket,
  type PlainHandlers,
  type WsData,
} from "./server.ts";

export interface EnvironmentInfo {
  readonly environmentId: string;
  readonly label: string;
  readonly serverVersion: string;
  readonly cwd: string;
  /** A headless browser runs preview tabs here (preview/previewManager.ts). */
  readonly serverBrowser?: boolean;
  /** Agents sign in to /mcp over MCP OAuth, with approval codes (auth/mcpOAuth.ts). */
  readonly mcpOAuth?: boolean;
}

export const AUTH_DESCRIPTOR = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "openseek_session",
} as const;

const nodeArch = (): string => (process.arch === "arm64" ? "arm64" : "x64");
const nodeOs = (): string =>
  process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";

/** The wire form of `ExecutionEnvironmentDescriptor`. */
export function environmentDescriptor(info: EnvironmentInfo) {
  return {
    environmentId: info.environmentId,
    label: info.label,
    platform: { os: nodeOs(), arch: nodeArch() },
    serverVersion: info.serverVersion,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      ...(info.serverBrowser ? { serverBrowser: true } : {}),
      ...(info.mcpOAuth ? { peerLinks: true, mcpModeLimitHeader: true, linkFence: true, mcpApprovalCodes: true, peerLinkPairingCodes: true } : {}),
      repositoryIdentity: true,
      sideChats: true,
      freshContext: false,
      fileAttachments: { maxUploadBytes: 10_000_000 },
      // Files attached to an answer reach the agent as paths (orch2/userQuestions.ts).
      questionAttachments: true,
      // Served through the gh CLI: pull requests with their checks, and issues.
      pullRequests: true,
      pullRequestChecks: true,
      issues: true,
      databaseStorage: true,
      storageCleanup: true,
      storageCleanupRun: true,
      // Live output of running commands (codex streams it; other agents report it when done).
      commandOutputStreaming: true,
      projectCloneTracking: true,
      threadWorkspaceMoves: true,
      threadProjectFromScratch: true,
      oneTimeSchedules: true,
      scheduledTaskThreadModes: true,
      // Sidebar organization: settle, snooze, pins and manual order (orch2/threadOrganization.ts).
      threadSettlement: true,
      threadAutoSettlement: true,
      threadAutoSettleOptOut: true,
      threadSnooze: true,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadVisitedTracking: true,
      threadStop: true,
      threadForceStop: true,
      projectOrganization: true,
      settledWorktreeCleanup: true,
    },
  };
}

/** The wire form of `/api/auth/session` for a loopback browser session. */
export function authSession() {
  return {
    authenticated: true,
    auth: AUTH_DESCRIPTOR,
    scopes: AuthStandardClientScopes,
    sessionMethod: "browser-session-cookie",
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
}

export interface UpstreamServerOptions {
  readonly host: string;
  readonly port: number;
  readonly info: EnvironmentInfo;
  readonly handlers: PlainHandlers;
  /** Built web app (packages/gui/web/dist); omit to serve only the API. */
  readonly staticDir?: string;
  /** Extra HTTP routes (assets, uploads), tried before the API fallback; null passes. */
  readonly routes?: (request: Request, pathname: string) => Response | null | Promise<Response | null>;
  /** Cross-origin callers allowed besides this server's own origin; defaults to the Tauri webview. */
  readonly allowedOrigins?: readonly string[];
  /** Other websocket routes (the preview stream), by path; a path ending in "/" takes every path under it. */
  readonly sockets?: Readonly<Record<string, ExtraSocket>>;
  /** Pairing and sessions for callers from the network; unset trusts every caller (tests). */
  readonly access?: {
    readonly store: AccessStore;
    /** MCP OAuth (auth/mcpOAuth.ts): agents and linked environments sign in to /mcp. */
    readonly oauth?: (request: Request, pathname: string, principal: Principal, peer: string | null) => Promise<Response | null>;
  };
  /** Where to listen while network access is on; defaults to every interface. */
  readonly networkHost?: string;
  /** The caller's address; defaults to what Bun saw (tests swap it). */
  readonly peerAddress?: (request: Request) => string | null;
}

/** A websocket route besides `/ws`; its connections carry `{ url }` as their data. */
export interface ExtraSocket {
  open(ws: ServerWebSocket<never>): void;
  message(ws: ServerWebSocket<never>, message: string | Buffer): void;
  close(ws: ServerWebSocket<never>, code: number, reason: string): void;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function serveStatic(root: string, pathname: string): Response {
  const target = normalize(join(root, decodeURIComponent(pathname)));
  if (!target.startsWith(normalize(root))) return new Response("forbidden", { status: 403 });
  if (existsSync(target) && statSync(target).isFile()) return new Response(Bun.file(target));
  // Client-side routes fall back to the app shell.
  return new Response(Bun.file(join(root, "index.html")), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/** A running environment server; with network access on it can move between listen addresses. */
export interface EnvironmentServer {
  readonly port: number;
  readonly hostname: string;
  stop(force?: boolean): void;
}

export function startUpstreamServer(options: UpstreamServerOptions): EnvironmentServer {
  const access = options.access;
  const descriptor = () => ({
    ...environmentDescriptor(options.info),
  });
  const authDescriptor = () => ({
    ...AUTH_DESCRIPTOR,
    policy: access?.store.exposure === "network-accessible" ? "remote-reachable" : "loopback-browser",
  });
  const networkHosts = (): ReadonlySet<string> => {
    if (access?.store.exposure !== "network-accessible") return new Set();
    const name = hostname().toLowerCase();
    return new Set([
      ...lanAddresses().map((entry) => (entry.address.includes(":") ? `[${entry.address}]` : entry.address)),
      name,
      name.endsWith(".local") ? name : `${name}.local`,
    ]);
  };
  const guard = originGuard(options.allowedOrigins ?? TAURI_ORIGINS, networkHosts);
  if (process.env.OPENSEEK_GUI_LOG_UNSUPPORTED === "list") {
    const unserved = [...ALL_RPC_METHODS].filter((method) => !(method in options.handlers));
    console.warn(`[unsupported] ${unserved.length} of ${ALL_RPC_METHODS.length}: ${unserved.join(" ")}`);
  }
  let current: Server<WsData>;
  const port = () => current.port ?? options.port;
  const peerOf = options.peerAddress ?? ((request: Request) => current.requestIP(request)?.address ?? null);
  // Sockets of paired browsers, so revoking a session closes them.
  const sessionSockets = new Map<string, Set<ServerWebSocket<WsData>>>();
  access?.store.onChange((event) => {
    if (event.type !== "clientRemoved") return;
    for (const ws of sessionSockets.get(event.payload.sessionId) ?? []) ws.close(4401, "session revoked");
  });
  const routes = access
    ? accessRoutes({
        store: access.store,
        ...(access.oauth ? { oauth: access.oauth } : {}),
        descriptor: authDescriptor,
        port,
        setExposure: async (mode) => {
          access.store.setExposure(mode);
          // After this response goes out: moving the listener drops its connections.
          setTimeout(() => void rebind().catch((cause) => console.error("network access: rebind failed", cause)), 100);
        },
      })
    : null;

  const route = async (request: Request, server: Server<WsData>): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    const peer = peerOf(request);
    const principal: Principal = access ? principalOf(request, access.store, peer) : { kind: "local" };
    if (principal === null && !isPublicPath(pathname)) return json({ error: "unauthenticated" }, 401);
    if (routes) {
      const handled = await routes(request, pathname, principal, peer);
      if (handled) return handled;
    } else if (pathname === "/api/auth/session") return json(authSession());
    const routed = options.routes ? await options.routes(request, pathname) : null;
    if (routed) return routed;
    const sessionId = principal?.kind === "session" ? principal.session.id : undefined;
    if (pathname === "/ws") {
      return server.upgrade(request, { data: { url: request.url, ...(sessionId ? { sessionId } : {}) } as WsData })
        ? undefined
        : new Response("websocket upgrade failed", { status: 400 });
    }
    const socketKey = options.sockets ? socketRoute(options.sockets, pathname) : undefined;
    if (socketKey !== undefined && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const data = { url: request.url, socket: socketKey, ...(sessionId ? { sessionId } : {}) };
      return server.upgrade(request, { data: data as unknown as WsData }) ? undefined : new Response("websocket upgrade failed", { status: 400 });
    }
    // Liveness probe for the desktop shell's supervisor (packages/gui-app/src-tauri).
    if (pathname === "/healthz") return json({ ok: true });
    if (pathname === "/.well-known/t3/environment") return json(descriptor());
    // Snapshot and other HTTP APIs fall back to the socket, as the client allows.
    if (/^\/(api|oauth|\.well-known|mcp)(\/|$)/.test(pathname)) return json({}, 404);
    if (options.staticDir) return serveStatic(options.staticDir, pathname);
    return new Response("not found", { status: 404 });
  };
  const sockets = withExtraSockets(createRpcWebSocket(options.handlers), options.sockets ?? {});
  const tracked = {
    ...sockets,
    open(ws: ServerWebSocket<WsData>) {
      const sessionId = (ws.data as { sessionId?: string }).sessionId;
      if (sessionId && access) {
        const set = sessionSockets.get(sessionId) ?? new Set();
        sessionSockets.set(sessionId, set);
        set.add(ws);
        access.store.connected(sessionId, 1);
      }
      sockets.open(ws);
    },
    close(ws: ServerWebSocket<WsData>, code: number, reason: string) {
      const sessionId = (ws.data as { sessionId?: string }).sessionId;
      if (sessionId && access) {
        sessionSockets.get(sessionId)?.delete(ws);
        if (sessionSockets.get(sessionId)?.size === 0) sessionSockets.delete(sessionId);
        access.store.connected(sessionId, -1);
      }
      sockets.close(ws, code, reason);
    },
  };
  const listen = (hostnameToBind: string, portToBind: number) =>
    Bun.serve<WsData>({
      hostname: hostnameToBind,
      port: portToBind,
      async fetch(request, server) {
        const refused = guard.check(request);
        if (refused) {
          if (process.env.OPENSEEK_GUI_LOG_REFUSED === "1") {
            console.error(`refused ${request.method} ${new URL(request.url).pathname} host=${request.headers.get("host")} origin=${request.headers.get("origin")}`);
          }
          return refused;
        }
        const cors = guard.corsHeaders(request);
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        // An MCP tool call may wait minutes (a secret card, a thread wait); Bun's idle timeout
        // would otherwise close the connection while the answer is pending.
        if (new URL(request.url).pathname === "/mcp") server.timeout(request, 0);
        const response = await route(request, server);
        if (response === undefined) return undefined; // upgraded to a websocket
        if (Object.keys(cors).length === 0) return response;
        const headers = new Headers(response.headers);
        for (const [k, v] of Object.entries(cors)) headers.set(k, v);
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      },
      websocket: tracked,
    });
  const wantedHost = () => (access?.store.exposure === "network-accessible" ? (options.networkHost ?? "0.0.0.0") : options.host);
  current = listen(wantedHost(), options.port);
  // Network access moves the listener; open sockets drop and the clients reconnect.
  async function rebind() {
    const host = wantedHost();
    if (current.hostname === host) return;
    const keep = current.port ?? options.port;
    current.stop(true);
    for (let attempt = 0; ; attempt++) {
      try {
        current = listen(host, keep);
        return;
      } catch (cause) {
        if (attempt >= 20) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
  return {
    get port() {
      return port();
    },
    get hostname() {
      return current.hostname ?? options.host;
    },
    stop(force?: boolean) {
      current.stop(force);
    },
  };
}

/** The socket route for a path: an exact key, or a key ending in "/" that prefixes it. */
function socketRoute(sockets: Readonly<Record<string, ExtraSocket>>, pathname: string): string | undefined {
  if (Object.hasOwn(sockets, pathname)) return pathname;
  return Object.keys(sockets).find((key) => key.endsWith("/") && pathname.startsWith(key));
}

/** The RPC socket's handlers, with connections of other routes sent to theirs. */
function withExtraSockets(rpc: ReturnType<typeof createRpcWebSocket>, sockets: Readonly<Record<string, ExtraSocket>>) {
  const extra = (ws: ServerWebSocket<WsData>) => {
    const path = (ws.data as { socket?: string }).socket;
    return path === undefined ? undefined : sockets[path];
  };
  return {
    open(ws: ServerWebSocket<WsData>) {
      const socket = extra(ws);
      if (socket) socket.open(ws as never);
      else rpc.open(ws);
    },
    message(ws: ServerWebSocket<WsData>, message: string | Buffer) {
      const socket = extra(ws);
      if (socket) socket.message(ws as never, message);
      else rpc.message(ws, message);
    },
    close(ws: ServerWebSocket<WsData>, code: number, reason: string) {
      const socket = extra(ws);
      if (socket) socket.close(ws as never, code, reason);
      else rpc.close(ws, code, reason);
    },
  };
}
