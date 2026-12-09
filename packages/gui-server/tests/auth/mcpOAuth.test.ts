import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Schema from "effect/Schema";

import { AccessStore } from "../../src/auth/access.ts";
import { clientMetadata, type Principal } from "../../src/auth/http.ts";
import { mcpOAuth, redirectMatches, signingKey } from "../../src/auth/mcpOAuth.ts";
import { McpTokens, mcpServer } from "../../src/mcp/server.ts";

const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
let linksOn = true;
const store = new AccessStore(join(dir, "access.json"));
const oauth = mcpOAuth({
  store,
  key: signingKey(join(dir, "mcp-oauth-key")),
  linksEnabled: () => linksOn,
  clientMetadata,
});
const mcp = mcpServer({
  tokens: new McpTokens(),
  tools: [
    {
      name: "openseek_echo",
      title: "Echo",
      description: "Echo",
      parameters: Schema.Struct({}),
      annotations: { readOnlyHint: true },
      capability: "orchestration",
      handler: async (_input, caller) => ({ structured: { threadId: caller.threadId, client: caller.client ?? null } }),
    },
    {
      name: "preview_snapshot",
      title: "Preview",
      description: "Preview",
      parameters: Schema.Struct({}),
      annotations: {},
      capability: "preview",
      handler: async () => ({ structured: {} }),
    },
  ],
  enabled: () => true,
  version: "test",
  authenticateClient: (token) => store.authenticateMcpClient(token),
});

const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    // The tests act as a remote caller unless they say otherwise.
    const principal: Principal = request.headers.get("x-test-local") ? { kind: "local" } : null;
    return (await oauth.route(request, pathname, principal, "10.0.0.9")) ?? (await mcp.route(request, pathname)) ?? new Response("nf", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const redirect = "http://127.0.0.1/t3code-peer-link";

async function register(softwareId?: string) {
  const response = await post("/oauth/mcp/register", {
    client_name: "OpenSeek · Laptop",
    redirect_uris: [redirect],
    ...(softwareId ? { software_id: softwareId } : {}),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

const authorization = (clientId: string, challenge: string) => ({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "st-1",
  resource: `${base}/mcp`,
});

type SignIn = { status: number; body: Record<string, unknown>; code: string; client: Record<string, string>; verifier: string; error?: undefined } | { error: string; status?: undefined; body?: undefined; code?: undefined; client?: undefined; verifier?: undefined };
async function signIn(code: string, access: string, softwareId?: string): Promise<SignIn> {
  const client = (await register(softwareId)).body;
  const { verifier, challenge } = pkce();
  const decision = await post("/oauth/mcp/decision", {
    authorization: authorization(client.client_id!, challenge),
    decision: { _tag: "pairing-code", access, code },
  });
  const decided = (await decision.json()) as { redirectTo?: string; message?: string };
  if (!decided.redirectTo) return { error: decided.message ?? "no redirect" };
  const back = new URL(decided.redirectTo);
  expect(back.searchParams.get("state")).toBe("st-1");
  const token = await fetch(`${base}/oauth/mcp/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: redirect,
      client_id: client.client_id!,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    }),
  });
  return { status: token.status, body: (await token.json()) as Record<string, unknown>, code: back.searchParams.get("code")!, client, verifier };
}

const callMcp = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("MCP OAuth", () => {
  test("publishes discovery metadata", async () => {
    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta.token_endpoint).toBe(`${base}/oauth/mcp/token`);
    const resource = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(`${base}/mcp`);
    const unauthorized = await callMcp("nope", { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
  });

  test("an approval code signs an agent in, and its token reaches only client tools", async () => {
    const code = store.createPairingLink({ access: "auto" }).credential;
    expect(code.startsWith("AUTO-")).toBe(true);
    // Not a browser pairing code, and never listed with them.
    expect(store.snapshot().pairingLinks).toHaveLength(0);
    expect(() => store.exchange(code, {})).toThrow();
    const signed = await signIn(code, "auto");
    if (signed.error !== undefined) throw new Error(signed.error);
    expect(signed.body.token_type).toBe("Bearer");
    const token = String(signed.body.access_token);
    const listed = (await (await callMcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(["openseek_echo"]);
    const called = (await (await callMcp(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "openseek_echo" } }, { "t3-mode-limit": "approval-required/default" })).json()) as {
      result: { structuredContent: { client: { access: string; label: string; narrowedTo: unknown } } };
    };
    expect(called.result.structuredContent.client.access).toBe("auto");
    expect(called.result.structuredContent.client.label).toBe("OpenSeek · Laptop");
    expect(called.result.structuredContent.client.narrowedTo).toEqual({ runtimeMode: "approval-required", interactionMode: "default" });
    const bad = await callMcp(token, { jsonrpc: "2.0", id: 3, method: "ping" }, { "t3-mode-limit": "everything" });
    expect(bad.status).toBe(400);
    // The agent's session is listed as a bot, and its token is no browser cookie.
    const session = store.snapshot().clientSessions.find((entry) => entry.method === "bearer-access-token");
    expect(session?.subject).toBe("mcp-client");
    expect(store.authenticate(token)).toBeNull();
    // Revoked tokens stop working.
    const revoked = await post("/oauth/mcp/revoke", { token });
    expect(revoked.status).toBe(200);
    expect((await callMcp(token, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401);
  });

  test("codes are single use and PKCE must match", async () => {
    const code = store.createPairingLink({ access: "read-only" }).credential;
    const signed = await signIn(code, "read-only");
    if (signed.error !== undefined) throw new Error(signed.error);
    expect(signed.body.scope).toBe("orchestration:read");
    // The same authorization code again is refused.
    const again = await fetch(`${base}/oauth/mcp/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: signed.code, redirect_uri: redirect, client_id: signed.client.client_id!, code_verifier: signed.verifier }),
    });
    expect(((await again.json()) as { error: string }).error).toBe("invalid_grant");
    // The pairing code is spent.
    expect((await signIn(code, "read-only")).error).toContain("unknown");
  });

  test("a code for less access cannot approve more", async () => {
    const code = store.createPairingLink({ access: "read-only" }).credential;
    expect((await signIn(code, "full-access")).error).toContain("unknown");
    const plain = store.createPairingLink({ scopes: ["orchestration:read"] }).credential;
    expect((await signIn(plain, "auto")).error).toContain("does not allow");
  });

  test("peer links need a plain code and Labs turned on", async () => {
    const approval = store.createPairingLink({ access: "auto" }).credential;
    expect((await signIn(approval, "auto", "t3code-peer-link")).error).toContain("plain pairing code");
    const peerCode = store.createPairingLink({ access: "auto", purpose: "peer-link" });
    expect(peerCode.purpose).toBe("peer-link");
    // A peer-link code cannot sign in an ordinary agent.
    expect((await signIn(peerCode.credential, "auto")).error).toContain("unknown");
    const linkCode = store.createPairingLink({ access: "auto", purpose: "peer-link" }).credential;
    const linked = await signIn(linkCode, "auto", "t3code-peer-link");
    if (linked.error !== undefined) throw new Error(linked.error);
    const response = await callMcp(String(linked.body.access_token), { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(response.headers.get("t3-link-expires-at")).toBeTruthy();
    linksOn = false;
    expect((await register("t3code-peer-link")).status).toBe(400);
    linksOn = true;
  });

  test("a local browser approves in one click with its csrf token", async () => {
    const client = (await register()).body;
    const { challenge } = pkce();
    const auth = authorization(client.client_id!, challenge);
    const remote = (await (await post("/oauth/mcp/approval", auth)).json()) as Record<string, unknown>;
    expect(remote.csrfToken).toBeUndefined();
    const local = (await (await post("/oauth/mcp/approval", auth, { "x-test-local": "1" })).json()) as { csrfToken: string; oneClickAccess: string[] };
    expect(local.oneClickAccess).toContain("full-access");
    const denied = (await (await post("/oauth/mcp/decision", { authorization: auth, decision: { _tag: "browser-session", access: "auto", csrfToken: "forged" } }, { "x-test-local": "1" })).json()) as { message?: string };
    expect(denied.message).toContain("cannot approve");
    const approved = (await (await post("/oauth/mcp/decision", { authorization: auth, decision: { _tag: "browser-session", access: "auto", csrfToken: local.csrfToken } }, { "x-test-local": "1" })).json()) as { redirectTo: string };
    expect(new URL(approved.redirectTo).searchParams.get("code")).toBeTruthy();
    const deny = (await (await post("/oauth/mcp/decision", { authorization: auth, decision: { _tag: "deny" } })).json()) as { redirectTo: string };
    expect(new URL(deny.redirectTo).searchParams.get("error")).toBe("access_denied");
  });

  test("authorize sends a valid request to the approval page, and never redirects an unknown client", async () => {
    const client = (await register()).body;
    const { challenge } = pkce();
    const query = new URLSearchParams(authorization(client.client_id!, challenge));
    const ok = await fetch(`${base}/oauth/mcp/authorize?${query}`, { redirect: "manual" });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toStartWith("/connect-agent?");
    query.set("client_id", `${client.client_id}x`);
    const unknown = await fetch(`${base}/oauth/mcp/authorize?${query}`, { redirect: "manual" });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("unknown app");
    query.set("client_id", client.client_id!);
    query.set("code_challenge_method", "plain");
    const bad = await fetch(`${base}/oauth/mcp/authorize?${query}`, { redirect: "manual" });
    expect(new URL(bad.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  test("loopback redirects ignore the port", () => {
    expect(redirectMatches("http://127.0.0.1/cb", "http://127.0.0.1:5555/cb")).toBe(true);
    expect(redirectMatches("https://a.example/cb", "https://a.example:444/cb")).toBe(false);
    expect(redirectMatches("http://evil.example/cb", "http://evil.example/cb")).toBe(false);
  });
});
