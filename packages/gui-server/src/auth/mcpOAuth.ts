// MCP OAuth for /mcp (upstream apps/server/src/auth/McpOAuth.ts and mcpOAuthHttp.ts @962ed9cb):
// an outside agent, or another environment linking to this one, signs in with authorization code
// + PKCE. Registration is stateless (the client id is signed metadata); the owner approves on
// /connect-agent with a pairing code or, from a paired or local browser, in one click.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  type AuthMcpClientAccess,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  MCP_PEER_LINK_SOFTWARE_ID,
  mcpClientScopes,
  parseMcpApprovalCode,
} from "@openseek-gui/contracts";

import { AccessError, type AccessStore, type ClientMetadata } from "./access.ts";
import type { Principal } from "./http.ts";

const AUTHORIZATION_CODE_TTL_MS = 60_000;
const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS = 5;
const MAX_CLIENT_ID_LENGTH = 10_240;
const DEFAULT_CLIENT_NAME = "MCP client";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const MCP_OAUTH_SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const ACCESS_LEVELS: readonly AuthMcpClientAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];
export const APPROVAL_PAGE_PATH = "/connect-agent";

export interface McpOAuthUrls {
  readonly issuer: string;
  readonly resource: string;
}

export const requestUrls = (request: Request): McpOAuthUrls => {
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const proto = request.headers.get("x-forwarded-proto") === "https" ? "https:" : url.protocol;
  const origin = `${proto}//${host}`;
  return { issuer: origin, resource: `${origin}/mcp` };
};

export const protectedResourceMetadata = (urls: McpOAuthUrls) => ({
  resource: urls.resource,
  authorization_servers: [urls.issuer],
  scopes_supported: MCP_OAUTH_SCOPES,
  bearer_methods_supported: ["header"],
  resource_name: "OpenSeek",
});

export const authorizationServerMetadata = (urls: McpOAuthUrls) => ({
  issuer: urls.issuer,
  authorization_endpoint: `${urls.issuer}/oauth/mcp/authorize`,
  token_endpoint: `${urls.issuer}/oauth/mcp/token`,
  registration_endpoint: `${urls.issuer}/oauth/mcp/register`,
  revocation_endpoint: `${urls.issuer}/oauth/mcp/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: MCP_OAUTH_SCOPES,
  authorization_response_iss_parameter_supported: true,
});

const parseRedirect = (value: string): URL | undefined => {
  if (value.length > MAX_REDIRECT_URI_LENGTH || value.includes("#")) return undefined;
  try {
    const url = new URL(value);
    const allowed = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname));
    return allowed && url.username === "" && url.password === "" ? url : undefined;
  } catch {
    return undefined;
  }
};

/** Loopback redirects ignore port (RFC 8252 §7.3); HTTPS redirects match exactly. */
export const redirectMatches = (registered: string, presented: string): boolean => {
  const left = parseRedirect(registered);
  const right = parseRedirect(presented);
  if (left === undefined || right === undefined) return false;
  if (left.protocol === "https:" || right.protocol === "https:") return left.href === right.href;
  return left.hostname === right.hostname && left.pathname === right.pathname && left.search === right.search;
};

const sameResource = (urls: McpOAuthUrls, presented: string | undefined): boolean => {
  if (presented === undefined) return true;
  if (presented.includes("#")) return false;
  try {
    const url = new URL(presented);
    return `${url.origin}${url.pathname.replace(/\/+$/u, "")}` === urls.resource;
  } catch {
    return false;
  }
};

export interface McpOAuthClient {
  readonly clientId: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly peerLink: boolean;
}

interface AuthorizationRequest {
  readonly client: McpOAuthClient;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string | undefined;
  readonly resource: string;
  readonly issuer: string;
}

interface PendingCode {
  readonly clientId: string;
  readonly clientName: string;
  readonly peerLink: boolean;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly access: AuthMcpClientAccess;
  readonly approvedAtRevocationCount: number;
  readonly expiresAtMs: number;
}

/** Never redirected: the client or its redirect is not verified. */
class PageError extends Error {}
/** Sent back to the (verified) redirect URI. */
class RedirectError extends Error {
  constructor(
    readonly error: "invalid_request" | "unsupported_response_type" | "invalid_target",
    readonly description: string,
    readonly redirectUri: string,
    readonly state: string | undefined,
  ) {
    super(description);
  }
}

const redirectWith = (redirectUri: string, params: Record<string, string | undefined>) => {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  return url.toString();
};

const redirectForError = (error: RedirectError, issuer: string) =>
  redirectWith(error.redirectUri, { error: error.error, error_description: error.description, state: error.state, iss: issuer });

const base64Url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** A 32-byte signing key kept beside the data (mode 0600), made on first use. */
export function signingKey(file: string): Buffer {
  if (existsSync(file)) {
    const stored = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    if (stored.length === 32) return stored;
  }
  const key = randomBytes(32);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, key.toString("base64url"), { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}

const ERROR_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

const errorPage = (description: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in failed</title><style>body{font:15px/1.5 -apple-system,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222}h1{font-size:1.2rem}</style></head><body><h1>This sign-in cannot continue</h1><p>${escapeHtml(description)}</p><p>Close this page and start the sign-in again from your agent.</p></body></html>`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...headers },
  });

const approvalError = (message: string) => json({ _tag: "AuthMcpApprovalError", message }, 400);

async function readFields(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/x-www-form-urlencoded")) {
      return Object.fromEntries(new URLSearchParams(await request.text()));
    }
    const parsed = (await request.json()) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

export interface McpOAuthOptions {
  readonly store: AccessStore;
  readonly key: Buffer;
  /** Whether this environment accepts links from others (Settings → Labs). */
  readonly linksEnabled: () => boolean;
  readonly clientMetadata: (request: Request, peer: string | null) => ClientMetadata;
  readonly now?: () => number;
}

export function mcpOAuth(options: McpOAuthOptions) {
  const now = options.now ?? Date.now;
  const codes = new Map<string, PendingCode>();
  const sign = (domain: string, payload: string) => createHmac("sha256", options.key).update(`${domain}.${payload}`).digest("base64url");

  const signClientId = (name: string, redirectUris: readonly string[], peerLink: boolean) => {
    const body = base64Url(JSON.stringify({ v: 1, n: name, r: redirectUris, ...(peerLink ? { p: 1 } : {}) }));
    return `${body}.${sign("mcp-client-id", body)}`;
  };

  const parseClientId = (clientId: string): McpOAuthClient | undefined => {
    const [body, signature, extra] = clientId.split(".");
    if (!body || !signature || extra !== undefined) return undefined;
    if (!sameText(signature, sign("mcp-client-id", body))) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { v?: unknown; n?: unknown; r?: unknown; p?: unknown };
      if (payload.v !== 1 || typeof payload.n !== "string" || !Array.isArray(payload.r) || !payload.r.every((uri) => typeof uri === "string")) {
        return undefined;
      }
      return { clientId, name: payload.n, redirectUris: payload.r as string[], peerLink: payload.p === 1 };
    } catch {
      return undefined;
    }
  };

  const pkceVerifies = (verifier: string, challenge: string) =>
    CODE_VERIFIER_PATTERN.test(verifier) && sameText(createHash("sha256").update(verifier).digest("base64url"), challenge);

  const csrfToken = (holder: string, authorization: AuthorizationRequest) =>
    sign("mcp-csrf", JSON.stringify([holder, authorization.client.clientId, authorization.redirectUri, authorization.codeChallenge]));

  function register(metadata: Record<string, unknown>) {
    const rawName = text(metadata.client_name)?.trim() ?? "";
    const name = (rawName.length > 0 ? rawName : DEFAULT_CLIENT_NAME).slice(0, MAX_CLIENT_NAME_LENGTH);
    const redirectUris = Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
    const fail = (error: string, description: string) => json({ error, error_description: description }, 400);
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      return fail("invalid_redirect_uri", `Register between 1 and ${MAX_REDIRECT_URIS} redirect URIs.`);
    }
    if (!redirectUris.every((uri) => typeof uri === "string" && parseRedirect(uri) !== undefined)) {
      return fail("invalid_redirect_uri", "Redirect URIs must be https, or http on localhost, 127.0.0.1 or [::1].");
    }
    const peerLink = metadata.software_id === MCP_PEER_LINK_SOFTWARE_ID;
    if (peerLink && !options.linksEnabled()) {
      return fail(
        "invalid_client_metadata",
        "Linked environments is off on that machine. Turn it on in its Settings → Labs.",
      );
    }
    const clientId = signClientId(name, redirectUris as string[], peerLink);
    if (redirectUris.length > MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS && clientId.length > MAX_CLIENT_ID_LENGTH) {
      return fail("invalid_redirect_uri", "Redirect URIs are too long to fit in an authorization request.");
    }
    return json(
      {
        client_id: clientId,
        client_name: name,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  }

  function validateAuthorization(urls: McpOAuthUrls, request: Record<string, unknown>): AuthorizationRequest {
    const client = parseClientId(text(request.client_id) ?? "");
    if (client === undefined) throw new PageError("This sign-in link names an unknown app. Start the sign-in again from it.");
    const redirectUri = text(request.redirect_uri);
    if (redirectUri === undefined || !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))) {
      throw new PageError("This sign-in link sends you to an address the app did not register.");
    }
    const state = text(request.state);
    if (request.response_type !== "code") {
      throw new RedirectError("unsupported_response_type", "Only response_type=code is supported.", redirectUri, state);
    }
    const codeChallenge = text(request.code_challenge);
    if (request.code_challenge_method !== "S256" || codeChallenge === undefined || !CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
      throw new RedirectError("invalid_request", "PKCE with code_challenge_method=S256 is required.", redirectUri, state);
    }
    if (!sameResource(urls, text(request.resource))) {
      throw new RedirectError("invalid_target", `This server only issues tokens for ${urls.resource}.`, redirectUri, state);
    }
    return { client, redirectUri, codeChallenge, state, resource: urls.resource, issuer: urls.issuer };
  }

  /** A local or paired browser that may approve in one click, with its csrf token and scopes. */
  function approvingSession(principal: Principal, authorization: AuthorizationRequest) {
    if (principal === null) return undefined;
    const holder = principal.kind === "local" ? "local" : principal.session.id;
    const scopes: readonly string[] = principal.kind === "local" ? AuthStandardClientScopes : principal.session.scopes;
    if (!scopes.includes(AuthAccessWriteScope) || !scopes.includes(AuthOrchestrationReadScope)) return undefined;
    return { csrfToken: csrfToken(holder, authorization), scopes };
  }

  function mintCode(authorization: AuthorizationRequest, access: AuthMcpClientAccess, approvedAtRevocationCount: number) {
    const at = now();
    for (const [code, pending] of codes) if (pending.expiresAtMs <= at) codes.delete(code);
    const code = randomBytes(32).toString("base64url");
    codes.set(code, {
      clientId: authorization.client.clientId,
      clientName: authorization.client.name,
      peerLink: authorization.client.peerLink,
      redirectUri: authorization.redirectUri,
      codeChallenge: authorization.codeChallenge,
      resource: authorization.resource,
      access,
      approvedAtRevocationCount,
      expiresAtMs: at + AUTHORIZATION_CODE_TTL_MS,
    });
    return code;
  }

  /** Validates an authorization the page forwards; a redirect error answers with where to go. */
  function forwarded(urls: McpOAuthUrls, request: unknown): AuthorizationRequest | Response {
    const fields = request !== null && typeof request === "object" ? (request as Record<string, unknown>) : {};
    try {
      return validateAuthorization(urls, fields);
    } catch (cause) {
      if (cause instanceof PageError) return approvalError(cause.message);
      if (cause instanceof RedirectError) return json({ redirectTo: redirectForError(cause, urls.issuer) });
      throw cause;
    }
  }

  function decide(principal: Principal, authorization: AuthorizationRequest, decision: Record<string, unknown>): Response {
    if (decision._tag === "deny") {
      return json({ redirectTo: redirectWith(authorization.redirectUri, { error: "access_denied", state: authorization.state, iss: authorization.issuer }) });
    }
    const access = ACCESS_LEVELS.find((level) => level === decision.access);
    if (!access) return approvalError("Choose what this agent may do.");
    const approvedAtRevocationCount = options.store.otherSessionRevocationCount;
    let granted = access;
    if (decision._tag === "pairing-code") {
      const code = text(decision.code)?.trim() ?? "";
      if (!code) return approvalError("Enter a pairing code.");
      if (authorization.client.peerLink && parseMcpApprovalCode(code)) {
        return approvalError("Linking needs a plain pairing code, not an app approval code.");
      }
      try {
        granted = options.store.consumeMcpApprovalCode(code, access, authorization.client.peerLink);
      } catch (cause) {
        if (!(cause instanceof AccessError)) throw cause;
        return approvalError(
          cause.code === "insufficient_scope"
            ? "This code does not allow that level of access. Create one that does."
            : "This code is unknown, expired or already used.",
        );
      }
    } else if (decision._tag === "browser-session") {
      const session = approvingSession(principal, authorization);
      const presented = text(decision.csrfToken) ?? "";
      if (
        session === undefined ||
        !sameText(presented, session.csrfToken) ||
        !mcpClientScopes(access).every((scope) => session.scopes.includes(scope))
      ) {
        return approvalError("Your session cannot approve this request. Enter a pairing code instead.");
      }
    } else {
      return approvalError("Unknown decision.");
    }
    const code = mintCode(authorization, granted, approvedAtRevocationCount);
    return json({ redirectTo: redirectWith(authorization.redirectUri, { code, state: authorization.state, iss: authorization.issuer }) });
  }

  function exchangeCode(request: Request, peer: string | null, urls: McpOAuthUrls, fields: Record<string, unknown>): Response {
    const fail = (error: string, description: string) => json({ error, error_description: description }, 400);
    if (fields.grant_type !== "authorization_code") return fail("unsupported_grant_type", "Only authorization_code is supported.");
    const code = text(fields.code);
    const redirectUri = text(fields.redirect_uri);
    const clientId = text(fields.client_id);
    const verifier = text(fields.code_verifier);
    if (!code || !redirectUri || !clientId || !verifier) {
      return fail("invalid_request", "code, redirect_uri, client_id and code_verifier are required.");
    }
    if (parseClientId(clientId) === undefined) return fail("invalid_client", "The client is unknown.");
    // A presented code is spent even when a later check fails (RFC 6749 §4.1.2).
    const pending = codes.get(code);
    codes.delete(code);
    if (
      pending === undefined ||
      pending.expiresAtMs <= now() ||
      pending.clientId !== clientId ||
      pending.redirectUri !== redirectUri ||
      pending.resource !== urls.resource ||
      !sameResource(urls, text(fields.resource)) ||
      !pkceVerifies(verifier, pending.codeChallenge)
    ) {
      return fail("invalid_grant", "The authorization code is invalid or expired.");
    }
    try {
      const issued = options.store.issueMcpClientSession({
        label: pending.clientName,
        access: pending.access,
        peerLink: pending.peerLink,
        client: options.clientMetadata(request, peer),
        approvedAtRevocationCount: pending.approvedAtRevocationCount,
      });
      return json({
        access_token: issued.token,
        token_type: "Bearer",
        expires_in: Math.max(0, Math.floor((Date.parse(issued.expiresAt) - now()) / 1000)),
        scope: mcpClientScopes(pending.access).join(" "),
      });
    } catch (cause) {
      if (cause instanceof AccessError) return fail("invalid_grant", "The authorization code is invalid or expired.");
      throw cause;
    }
  }

  /** The OAuth routes; null passes the request on. */
  async function route(request: Request, pathname: string, principal: Principal, peer: string | null): Promise<Response | null> {
    const urls = requestUrls(request);
    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(protectedResourceMetadata(urls));
    }
    if (pathname === "/.well-known/oauth-authorization-server") return json(authorizationServerMetadata(urls));
    if (!pathname.startsWith("/oauth/mcp/")) return null;
    const action = pathname.slice("/oauth/mcp/".length);
    if (action === "authorize" && request.method === "GET") {
      const url = new URL(request.url);
      const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
      try {
        validateAuthorization(urls, Object.fromEntries(url.searchParams));
        return new Response(null, { status: 302, headers: { ...headers, location: `${APPROVAL_PAGE_PATH}${url.search}` } });
      } catch (cause) {
        if (cause instanceof PageError) return new Response(errorPage(cause.message), { status: 400, headers: ERROR_PAGE_HEADERS });
        if (cause instanceof RedirectError) return new Response(null, { status: 302, headers: { ...headers, location: redirectForError(cause, urls.issuer) } });
        throw cause;
      }
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const fields = await readFields(request);
    switch (action) {
      case "register":
        return register(fields);
      case "approval": {
        const resolved = forwarded(urls, fields);
        if (resolved instanceof Response) return resolved;
        const session = approvingSession(principal, resolved);
        return json({
          clientName: resolved.client.name,
          redirectHost: new URL(resolved.redirectUri).host,
          environmentHost: new URL(urls.issuer).host,
          ...(session === undefined
            ? {}
            : {
                csrfToken: session.csrfToken,
                oneClickAccess: ACCESS_LEVELS.filter((access) => mcpClientScopes(access).every((scope) => session.scopes.includes(scope))),
              }),
        });
      }
      case "decision": {
        const resolved = forwarded(urls, fields.authorization);
        if (resolved instanceof Response) return resolved;
        const decision = fields.decision !== null && typeof fields.decision === "object" ? (fields.decision as Record<string, unknown>) : {};
        return decide(principal, resolved, decision);
      }
      case "token":
        return exchangeCode(request, peer, urls, fields);
      case "revoke": {
        // RFC 7009 §2.2: an unknown or already revoked token gets the same 200.
        const token = text(fields.token);
        if (token) options.store.revokeMcpClientToken(token);
        return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
      }
      default:
        return json({ error: "not_found" }, 404);
    }
  }

  return { route, register, validateAuthorization };
}

/** Routes the OAuth flow needs before anyone has signed in. */
export function isOAuthPublicPath(pathname: string): boolean {
  return pathname.startsWith("/.well-known/oauth-") || pathname.startsWith("/oauth/mcp/");
}
