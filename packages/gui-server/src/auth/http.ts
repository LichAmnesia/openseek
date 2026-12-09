// The HTTP side of environment access: who a request is, the routes that pair and revoke
// browsers, and the network access switch. Upstream's routes and wire shapes
// (packages/contracts environmentHttp.ts), with cookie sessions only.
import { networkInterfaces } from "node:os";

import { type AuthMcpClientAccess, AuthStandardClientScopes, authScopeResponse, mcpClientScopes } from "@openseek-gui/contracts";
import type { Server } from "bun";

import { AccessError, type AccessStore, type ClientMetadata, type ExposureMode, type Session } from "./access.ts";
import { isOAuthPublicPath } from "./mcpOAuth.ts";

export const SESSION_COOKIE = "openseek_session";
export const NETWORK_ACCESS_PATH = "/api/openseek/network-access";

/** Who made a request: this machine, a paired browser, or nobody known. */
export type Principal = { readonly kind: "local" } | { readonly kind: "session"; readonly session: Session } | null;

const ACCESS_LEVELS: readonly AuthMcpClientAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackAddress(address: string | null | undefined): boolean {
  return address !== null && address !== undefined && (LOOPBACK_ADDRESSES.has(address) || address.startsWith("127."));
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/** The peer address Bun saw; tests pass it in directly. */
export type PeerAddress = (request: Request) => string | null;

export const bunPeerAddress =
  (server: () => Server<unknown> | null): PeerAddress =>
  (request) =>
    server()?.requestIP(request)?.address ?? null;

export function principalOf(request: Request, store: AccessStore, peer: string | null): Principal {
  if (isLoopbackAddress(peer)) return { kind: "local" };
  const session = store.authenticate(readCookie(request, SESSION_COOKIE));
  return session ? { kind: "session", session } : null;
}

/** Routes anyone may reach: the app shell and what it needs to show the pairing screen. */
export function isPublicPath(pathname: string): boolean {
  if (pathname === "/healthz" || pathname === "/.well-known/t3/environment") return true;
  if (pathname === "/api/auth/session" || pathname === "/api/auth/browser-session") return true;
  if (pathname === "/ws") return false;
  // Bearer tokens guard it (mcp/server.ts), for agents and paired peers alike.
  if (pathname === "/mcp") return true;
  // MCP OAuth: discovery, registration, the approval page's calls and the token exchange.
  if (isOAuthPublicPath(pathname)) return true;
  return !/^\/(api|oauth|\.well-known|mcp)(\/|$)/.test(pathname);
}

/** This machine's addresses other callers can reach, IPv4 first. */
export function lanAddresses(): { address: string; tailnet: boolean }[] {
  const found: { address: string; tailnet: boolean; v6: boolean }[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === "IPv6" && entry.address.startsWith("fe80")) continue;
      // Tailscale hands out 100.64.0.0/10.
      const [a, b] = entry.address.split(".").map(Number);
      const tailnet = entry.family === "IPv4" && a === 100 && b! >= 64 && b! < 128;
      found.push({ address: entry.address, tailnet, v6: entry.family === "IPv6" });
    }
  }
  return found.sort((x, y) => Number(x.v6) - Number(y.v6) || Number(x.tailnet) - Number(y.tailnet)).map(({ address, tailnet }) => ({ address, tailnet }));
}

const urlHost = (address: string) => (address.includes(":") ? `[${address}]` : address);

/** Upstream's DesktopServerExposureState for this server. */
export function exposureState(mode: ExposureMode, port: number) {
  const lan = mode === "network-accessible" ? lanAddresses().find((entry) => !entry.address.includes(":")) : undefined;
  return {
    mode,
    endpointUrl: lan ? `http://${urlHost(lan.address)}:${port}` : null,
    advertisedHost: lan?.address ?? null,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  };
}

/** Upstream's AdvertisedEndpoint list: this machine, then each network address. */
export function advertisedEndpoints(mode: ExposureMode, port: number) {
  const reachable = mode === "network-accessible";
  const loopback = {
    id: `desktop-loopback:${port}`,
    label: "This machine",
    provider: { id: "desktop-core", label: "OpenSeek", kind: "core", isAddon: false },
    httpBaseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
    reachability: "loopback",
    compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
    source: "desktop-core",
    status: "available",
  };
  const lan = lanAddresses().map((entry, index) => ({
    id: `desktop-${entry.tailnet ? "tailnet" : "lan"}:${entry.address}:${port}`,
    label: entry.tailnet ? "Tailscale" : "Local network",
    provider: entry.tailnet
      ? { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: false }
      : { id: "desktop-core", label: "OpenSeek", kind: "core", isAddon: false },
    httpBaseUrl: `http://${urlHost(entry.address)}:${port}`,
    wsBaseUrl: `ws://${urlHost(entry.address)}:${port}`,
    reachability: entry.tailnet ? "private-network" : "lan",
    compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
    source: "desktop-core",
    status: reachable ? "available" : "unavailable",
    ...(index === 0 ? { isDefault: true } : {}),
  }));
  return [loopback, ...lan];
}

/** What upstream's server config lists as direct endpoints while the network can reach it. */
export function directEndpoints(mode: ExposureMode, port: number) {
  if (mode !== "network-accessible") return [];
  return lanAddresses()
    .filter((entry) => !entry.address.includes(":"))
    .map((entry) => ({ kind: entry.tailnet ? "tailnet" : "lan", httpBaseUrl: `http://${entry.address}:${port}` }));
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

const failure = (status: number, code: string, message: string) => json({ _tag: code, error: code, message }, status);

export function clientMetadata(request: Request, peer: string | null): ClientMetadata {
  const userAgent = request.headers.get("user-agent") ?? "";
  const os = /iPhone|iPad|iOS/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Mac OS X|Macintosh/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : undefined;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Chrome\//.test(userAgent)
      ? "Chrome"
      : /Firefox\//.test(userAgent)
        ? "Firefox"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : undefined;
  const deviceType = /iPad|Tablet/.test(userAgent) ? "tablet" : /Mobile|iPhone|Android/.test(userAgent) ? "mobile" : userAgent ? "desktop" : "unknown";
  return {
    ...(peer ? { ipAddress: peer.replace(/^::ffff:/, "") } : {}),
    ...(userAgent ? { userAgent: userAgent.slice(0, 300) } : {}),
    deviceType,
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  };
}

export interface AccessRoutesOptions {
  readonly store: AccessStore;
  readonly descriptor: () => Record<string, unknown>;
  readonly port: () => number;
  /** Turns network listening on or off; resolves once the listener moved. */
  readonly setExposure: (mode: ExposureMode) => Promise<void>;
  /** MCP OAuth routes (auth/mcpOAuth.ts), tried first; null passes. */
  readonly oauth?: (request: Request, pathname: string, principal: Principal, peer: string | null) => Promise<Response | null>;
}

const sessionState = (principal: Principal, descriptor: Record<string, unknown>) => {
  if (principal?.kind === "local") {
    return {
      authenticated: true,
      auth: descriptor,
      ...authScopeResponse([...AuthStandardClientScopes]),
      sessionMethod: "browser-session-cookie",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
  }
  if (principal?.kind === "session") {
    return {
      authenticated: true,
      auth: descriptor,
      ...authScopeResponse(principal.session.scopes as never),
      sessionMethod: "browser-session-cookie",
      sessionId: principal.session.id,
      expiresAt: principal.session.expiresAt,
    };
  }
  return { authenticated: false, auth: descriptor };
};

const holds = (principal: Principal, scope: string) =>
  principal?.kind === "local" || (principal?.kind === "session" && principal.session.scopes.includes(scope));

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = (await request.json()) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The access routes; null passes the request on. */
export function accessRoutes(options: AccessRoutesOptions) {
  const { store } = options;
  return async (request: Request, pathname: string, principal: Principal, peer: string | null): Promise<Response | null> => {
    if (options.oauth) {
      const handled = await options.oauth(request, pathname, principal, peer);
      if (handled) return handled;
    }
    if (pathname === "/api/auth/session") return json(sessionState(principal, options.descriptor()));
    if (pathname === "/api/auth/browser-session" && request.method === "POST") {
      const credential = (await body(request)).credential;
      if (typeof credential !== "string" || !credential.trim()) return failure(400, "invalid_request", "A pairing credential is required.");
      try {
        const { session, token } = store.exchange(credential, clientMetadata(request, peer));
        const secure = new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
        const cookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000)}${secure ? "; Secure" : ""}`;
        return json(
          {
            authenticated: true,
            ...authScopeResponse(session.scopes as never),
            sessionMethod: "browser-session-cookie",
            expiresAt: session.expiresAt,
          },
          200,
          { "set-cookie": cookie },
        );
      } catch (cause) {
        if (cause instanceof AccessError) return failure(cause.status, cause.code, cause.message);
        throw cause;
      }
    }
    if (!pathname.startsWith("/api/auth/") && pathname !== NETWORK_ACCESS_PATH) return null;
    if (principal === null) return failure(401, "unauthenticated", "Pair this browser first.");
    const currentSession = principal.kind === "session" ? principal.session.id : null;

    if (pathname === NETWORK_ACCESS_PATH) {
      if (request.method === "POST") {
        if (!holds(principal, "environment:maintain")) return failure(403, "forbidden", "This session cannot change network access.");
        const mode = (await body(request)).mode;
        if (mode !== "local-only" && mode !== "network-accessible") return failure(400, "invalid_request", "Unknown mode.");
        try {
          await options.setExposure(mode);
        } catch (cause) {
          return failure(403, "forbidden", cause instanceof Error ? cause.message : String(cause));
        }
      }
      return json({
        state: exposureState(store.exposure, options.port()),
        endpoints: advertisedEndpoints(store.exposure, options.port()),
      });
    }
    if (request.method !== "POST") return failure(405, "method_not_allowed", "Use POST.");
    if (!holds(principal, "access:write")) return failure(403, "forbidden", "This session cannot manage access.");
    const input = await body(request);
    if (pathname === "/api/auth/pairing-token") {
      const access = ACCESS_LEVELS.find((level) => level === input.access);
      if (input.purpose === "peer-link" && !access) return failure(400, "invalid_request", "A peer link code needs an access level.");
      const requested = Array.isArray(input.scopes) ? input.scopes.filter((scope): scope is string => typeof scope === "string") : undefined;
      // A paired browser hands out no more than it holds.
      const held = principal.kind === "session" ? new Set(principal.session.scopes) : null;
      const scopes = (requested ?? [...AuthStandardClientScopes]).filter((scope) => held === null || held.has(scope));
      try {
        if (access && held !== null && !mcpClientScopes(access).every((scope) => held.has(scope))) {
          return failure(403, "forbidden", "This session cannot hand out that level of access.");
        }
        const link = store.createPairingLink({
          ...(typeof input.label === "string" ? { label: input.label } : {}),
          scopes,
          ...(access ? { access } : {}),
          ...(access && input.purpose === "peer-link" ? { purpose: "peer-link" as const } : {}),
        });
        return json(link);
      } catch (cause) {
        if (cause instanceof AccessError) return failure(cause.status, cause.code, cause.message);
        throw cause;
      }
    }
    if (pathname === "/api/auth/pairing-links/revoke") {
      return json({ revoked: typeof input.id === "string" && store.revokePairingLink(input.id) });
    }
    if (pathname === "/api/auth/clients/revoke") {
      return json({ revoked: typeof input.sessionId === "string" && store.revokeSession(input.sessionId) });
    }
    if (pathname === "/api/auth/clients/revoke-others") {
      return json({ revokedCount: store.revokeOthers(currentSession) });
    }
    return failure(404, "not_found", "Unknown access route.");
  };
}
