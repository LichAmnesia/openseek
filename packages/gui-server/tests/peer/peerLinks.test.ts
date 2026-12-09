// Two real in-process environments on 127.0.0.1: each runs our MCP OAuth server, AccessStore and
// /mcp. A links to B with a peer-link pairing code from B, calls a tool there, and unlinks.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AuthMcpClientAccess,
  PeerLink,
  PeerLinkClientPairingResult,
  PeerLinkError,
  PeerLinkName,
  PeerLinkRequestError,
  PeerLinkSummary,
  PeerLinkThreadReadError,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { AccessStore } from "../../src/auth/access.ts";
import { clientMetadata } from "../../src/auth/http.ts";
import { mcpOAuth, signingKey } from "../../src/auth/mcpOAuth.ts";
import { McpTokens, mcpServer } from "../../src/mcp/server.ts";
import { type LinkRequestOutcome, PEER_LINK_CLIENT_PAIRING_PATH, peerLinkHandlers } from "../../src/peer/handlers.ts";
import { PeerLinks, peerOrigin } from "../../src/peer/peerLinks.ts";
import { PeerMcpClient, PeerMcpError } from "../../src/peer/peerMcpClient.ts";

const root = mkdtempSync(join(tmpdir(), "peer-links-"));

interface Env {
  readonly id: string;
  readonly label: string;
  readonly store: AccessStore;
  readonly base: string;
  linksOn: boolean;
  capabilities: Record<string, unknown>;
  stop: () => void;
}

/** One environment: descriptor, MCP OAuth, /mcp with an echo tool, and a client-pairing route. */
function startEnv(label: string): Env {
  const dir = mkdtempSync(join(root, `${label}-`));
  const store = new AccessStore(join(dir, "access.json"));
  const env: Env = {
    id: `openseek-${label.toLowerCase()}-0001`,
    label,
    store,
    base: "",
    linksOn: true,
    capabilities: { mcpModeLimitHeader: true, linkFence: true, linkClientPairing: true, linkPairingForLink: true },
    stop: () => {},
  };
  const oauth = mcpOAuth({ store, key: signingKey(join(dir, "key")), linksEnabled: () => env.linksOn, clientMetadata });
  const mcp = mcpServer({
    tokens: new McpTokens(),
    tools: [
      {
        name: "openseek_echo",
        title: "Echo",
        description: "Echo",
        parameters: Schema.Struct({ say: Schema.optional(Schema.String) }),
        annotations: { readOnlyHint: true },
        capability: "orchestration",
        handler: async (input: { say?: string }, caller) => ({
          structured: { said: input.say ?? null, env: label, client: caller.client ?? null },
        }),
      },
      {
        name: "openseek_fail",
        title: "Fail",
        description: "Fail",
        parameters: Schema.Struct({}),
        annotations: { readOnlyHint: true },
        capability: "orchestration",
        handler: async () => {
          throw new Error("nope from the peer");
        },
      },
    ],
    enabled: () => true,
    version: "test",
    authenticateClient: (token) => store.authenticateMcpClient(token),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/.well-known/t3/environment") {
        return Response.json({ environmentId: env.id, label: env.label, capabilities: env.capabilities });
      }
      if (pathname === PEER_LINK_CLIENT_PAIRING_PATH && request.method === "POST") {
        // A stand-in for the linked side's issuer: only a full-access link's session.
        const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
        const caller = store.authenticateMcpClient(token);
        if (!caller?.peerLink || caller.access !== "full-access") return Response.json({ _tag: "Forbidden" }, { status: 403 });
        const body = (await request.json()) as { link?: { access: AuthMcpClientAccess }; clientLabel: string };
        const issued = body.link
          ? store.createPairingLink({ access: body.link.access, purpose: "peer-link", label: `Link · via ${caller.label}` })
          : store.createPairingLink({ label: `${body.clientLabel} · via ${caller.label}` });
        return Response.json({ credential: issued.credential, expiresAt: issued.expiresAt });
      }
      return (await oauth.route(request, pathname, null, "127.0.0.1")) ?? (await mcp.route(request, pathname)) ?? new Response("nf", { status: 404 });
    },
  });
  (env as { base: string }).base = `http://127.0.0.1:${server.port}`;
  env.stop = () => server.stop(true);
  return env;
}

const a = startEnv("Alpha");
const b = startEnv("Bravo");
afterAll(() => {
  a.stop();
  b.stop();
});

let aLinksOn = true;
const linksFile = join(root, "a-data", "peer-links.json");
const makeLinks = () =>
  new PeerLinks({
    file: linksFile,
    enabled: () => aLinksOn,
    self: () => ({ environmentId: a.id, label: a.label }),
    // Both test environments are on this machine's loopback.
    isOwnLoopback: () => false,
  });
const links = makeLinks();
const mcp = new PeerMcpClient({ links, selfLabel: () => a.label });
const handlers = peerLinkHandlers({ links, mcp }) as Record<string, (payload: unknown, ctx: { signal: AbortSignal }) => unknown>;
const ctx = { signal: new AbortController().signal };
const call = (method: string, payload: unknown) => handlers[method]!(payload, ctx) as Promise<unknown>;

const decodes = <S extends Schema.Top>(schema: S, value: unknown) => Schema.decodeUnknownSync(Schema.toCodecJson(schema) as never)(value);

async function rejection(promise: unknown): Promise<unknown> {
  try {
    await promise;
  } catch (cause) {
    return cause;
  }
  throw new Error("expected a rejection");
}

const peerCode = (env: Env, access: AuthMcpClientAccess = "auto") => env.store.createPairingLink({ access, purpose: "peer-link" }).credential;
const storedToken = () => {
  const file = JSON.parse(readFileSync(linksFile, "utf8")) as { links: { environmentId: string; token: string }[] };
  return file.links.find((link) => link.environmentId === b.id)?.token;
};

describe("peer origin rules", () => {
  test("https anywhere, http only on loopback or a Tailscale address", () => {
    expect(peerOrigin("https://box.example.com/some/path?q=1")).toBe("https://box.example.com");
    expect(peerOrigin("http://127.0.0.1:3773/")).toBe("http://127.0.0.1:3773");
    expect(peerOrigin("http://localhost:1")).toBe("http://localhost:1");
    expect(() => peerOrigin("http://100.101.1.2:3773")).toThrow();
    expect(peerOrigin("http://laptop.tail1234.ts.net")).toBe("http://laptop.tail1234.ts.net");
    for (const bad of ["http://192.168.1.5:3773", "http://box.example.com", "ftp://x", "not a url"]) {
      const error = (() => {
        try {
          peerOrigin(bad);
        } catch (cause) {
          return cause;
        }
      })();
      expect(error).toBeInstanceOf(PeerLinkError);
      expect((error as PeerLinkError).reason).toBe("unreachable");
    }
  });
});

describe("linking another environment", () => {
  test("refuses while Linked environments is off here", async () => {
    aLinksOn = false;
    const error = (await rejection(call("peerLinks.link", { url: b.base, pairingCode: peerCode(b), access: "auto" }))) as PeerLinkError;
    aLinksOn = true;
    expect(error).toBeInstanceOf(PeerLinkError);
    expect(error.reason).toBe("disabled");
  });

  test("refuses this environment itself, a peer without link limits, and a bad code", async () => {
    const self = (await rejection(links.link({ url: a.base, pairingCode: peerCode(a), access: "auto" }))) as PeerLinkError;
    expect(self.reason).toBe("self");

    b.capabilities = { mcpModeLimitHeader: true };
    const old = (await rejection(links.link({ url: b.base, pairingCode: peerCode(b), access: "auto" }))) as PeerLinkError;
    expect(old.reason).toBe("incompatible");
    b.capabilities = { mcpModeLimitHeader: true, linkFence: true, linkClientPairing: true, linkPairingForLink: true };

    const bad = (await rejection(links.link({ url: b.base, pairingCode: "WRONG-CODE-1234", access: "auto" }))) as PeerLinkError;
    expect(bad.reason).toBe("pairing_rejected");
    expect(bad.message).toContain("unknown");

    b.linksOn = false;
    const off = (await rejection(links.link({ url: b.base, pairingCode: peerCode(b), access: "auto" }))) as PeerLinkError;
    b.linksOn = true;
    expect(off.reason).toBe("pairing_rejected");
    expect(off.message).toContain("Labs");

    const nowhere = (await rejection(links.link({ url: "http://127.0.0.1:9", pairingCode: "X", access: "auto" }))) as PeerLinkError;
    expect(nowhere.reason).toBe("unreachable");
    expect(links.names()).toEqual([]);
  });

  test("an expected environment skips addresses that answer as another", async () => {
    const error = (await rejection(
      links.link({ url: a.base, pairingCode: peerCode(b), access: "auto", expectedEnvironmentId: b.id, expectedLabel: "Bravo" }),
    )) as PeerLinkError;
    expect(error.reason).toBe("unreachable");
    expect(error.answeredAs).toBe("Alpha");
  });

  test("links, lists, calls a tool there, and unlinks (revoking the token there)", async () => {
    const linked = await call("peerLinks.link", { url: `${b.base}/`, pairingCode: peerCode(b), access: "auto" });
    decodes(PeerLink, linked);
    const link = linked as { environmentId: string; label: string; urls: string[]; access: string; expiresAt: string };
    expect(link).toMatchObject({ environmentId: b.id, label: "Bravo", urls: [b.base], access: "auto", lastError: null });
    expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now());

    // The token is kept, privately, and never in what the RPCs return.
    expect(statSync(linksFile).mode & 0o777).toBe(0o600);
    const token = storedToken()!;
    expect(token.length).toBeGreaterThan(20);
    expect(JSON.stringify(linked)).not.toContain(token);

    // B lists A's link as a bot session named after A.
    const session = b.store.snapshot().clientSessions.find((entry) => entry.method === "bearer-access-token");
    expect(session?.client.label).toBe("OpenSeek · Alpha");

    const listed = (await call("peerLinks.list", {})) as { links: unknown[] };
    decodes(Schema.Struct({ links: Schema.Array(PeerLinkSummary) }), listed);
    expect(listed.links).toHaveLength(1);
    expect(listed.links[0]).toMatchObject({ environmentId: b.id, status: "reachable" });
    expect(JSON.stringify(listed)).not.toContain(token);

    const names = await call("peerLinks.names", {});
    decodes(Schema.Struct({ links: Schema.Array(PeerLinkName) }), names);
    expect(names).toEqual({ links: [{ environmentId: b.id, label: "Bravo" }] });

    // A tool there, narrowed by the calling agent's modes and naming its thread.
    const tools = await mcp.listTools(b.id);
    expect(tools.map((tool) => tool.name)).toContain("openseek_echo");
    const result = await mcp.call({
      environmentId: b.id,
      tool: "openseek_echo",
      arguments: { say: "hi" },
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      sender: { environmentId: a.id, threadId: "thread-1", title: "Fix / the bug" },
    });
    const structured = result.structured as { said: string; env: string; client: Record<string, unknown> };
    expect(structured.said).toBe("hi");
    expect(structured.env).toBe("Bravo");
    expect(structured.client).toMatchObject({
      linked: true,
      access: "auto",
      label: "OpenSeek · Alpha",
      narrowedTo: { runtimeMode: "approval-required", interactionMode: "plan" },
      senderThread: { environmentId: a.id, threadId: "thread-1", title: "Fix / the bug" },
    });
    expect(links.get(b.id)?.lastError).toBeNull();

    // A tool's own error is the tool's, not the link's.
    const failed = (await rejection(mcp.call({ environmentId: b.id, tool: "openseek_fail", arguments: {}, limits: { runtimeMode: "auto", interactionMode: "default" } }))) as PeerMcpError;
    expect(failed).toBeInstanceOf(PeerMcpError);
    expect(failed.code).toBe("tool_error");
    expect(failed.message).toContain("nope from the peer");

    // Another instance reads the same file.
    expect(makeLinks().names()).toEqual([{ environmentId: b.id, label: "Bravo" }]);

    const removed = await call("peerLinks.unlink", { environmentId: b.id });
    expect(removed).toEqual({ removed: true, endedThere: true });
    expect(b.store.authenticateMcpClient(token)).toBeNull();
    expect(storedToken()).toBeUndefined();
    expect(await call("peerLinks.unlink", { environmentId: b.id })).toEqual({ removed: false, endedThere: false });
    const unknown = (await rejection(mcp.call({ environmentId: b.id, tool: "openseek_echo", arguments: {}, limits: { runtimeMode: "auto", interactionMode: "default" } }))) as PeerMcpError;
    expect(unknown.code).toBe("invalid_request");
  });

  test("a link the peer revoked reads as expired, and is recorded", async () => {
    await links.link({ url: b.base, pairingCode: peerCode(b, "read-only"), access: "read-only" });
    const token = storedToken()!;
    b.store.revokeMcpClientToken(token);
    const error = (await rejection(mcp.call({ environmentId: b.id, tool: "openseek_echo", arguments: {}, limits: { runtimeMode: "auto", interactionMode: "default" } }))) as PeerMcpError;
    expect(error.code).toBe("expired");
    expect(links.get(b.id)?.lastError).toContain("no longer accepts");
    expect((await links.unlink(b.id)).removed).toBe(true);
  });

  test("tracks T3-Link-Expires-At, and lists an expired link without asking it", async () => {
    let clock = Date.now();
    const timed = new PeerLinks({
      file: join(root, "timed", "links.json"),
      enabled: () => true,
      self: () => ({ environmentId: a.id, label: a.label }),
      now: () => clock,
    });
    const timedMcp = new PeerMcpClient({ links: timed, selfLabel: () => a.label });
    await timed.link({ url: b.base, pairingCode: peerCode(b), access: "auto" });
    // Pretend the link was made with a shorter life; using it renews it from the peer's header.
    const shortened = new Date(clock + 60_000).toISOString();
    (timed as unknown as { links: { expiresAt: string }[] }).links[0]!.expiresAt = shortened;
    await timedMcp.call({ environmentId: b.id, tool: "openseek_echo", arguments: {}, limits: { runtimeMode: "auto", interactionMode: "default" } });
    const renewed = timed.get(b.id)!.expiresAt;
    expect(Date.parse(renewed)).toBeGreaterThan(Date.parse(shortened));

    clock = Date.parse(renewed) + 1;
    const [summary] = await timed.list();
    expect(summary?.status).toBe("expired");
    expect(timed.names()).toEqual([]);
    const error = (await rejection(timed.resolve(b.id))) as PeerLinkError;
    expect(error.reason).toBe("expired");
    clock = Date.now();
    await timed.unlink(b.id);
  });

  test("pairClient and pairLink get a credential from a full-access link, and say why not otherwise", async () => {
    await links.link({ url: b.base, pairingCode: peerCode(b, "auto"), access: "auto" });
    const below = await call("peerLinks.pairClient", { environmentId: b.id });
    decodes(PeerLinkClientPairingResult, below);
    expect(below).toMatchObject({ type: "unsupported", reason: "link_access" });

    await links.link({ url: b.base, pairingCode: peerCode(b, "full-access"), access: "full-access" });
    const client = await call("peerLinks.pairClient", { environmentId: b.id });
    decodes(PeerLinkClientPairingResult, client);
    expect(client).toMatchObject({ type: "credential", environmentId: b.id, label: "Bravo", urls: [b.base] });
    const credential = (client as { credential: string }).credential;
    expect(b.store.snapshot().pairingLinks.some((link) => link.label?.includes("OpenSeek client"))).toBe(true);
    expect(credential.length).toBeGreaterThan(5);

    const forLink = await call("peerLinks.pairLink", { environmentId: b.id, access: "read-only" });
    decodes(PeerLinkClientPairingResult, forLink);
    expect(forLink).toMatchObject({ type: "credential" });
    // That code links a third environment to B.
    const c = startEnv("Charlie");
    try {
      const cLinks = new PeerLinks({
        file: join(root, "c", "links.json"),
        enabled: () => true,
        self: () => ({ environmentId: c.id, label: c.label }),
      });
      const viaA = await cLinks.link({ url: b.base, pairingCode: (forLink as { credential: string }).credential, access: "read-only" });
      expect(viaA.environmentId).toBe(b.id);
    } finally {
      c.stop();
    }

    b.capabilities = { mcpModeLimitHeader: true, linkFence: true };
    expect(await call("peerLinks.pairClient", { environmentId: b.id })).toMatchObject({ type: "unsupported", reason: "version" });
    b.capabilities = { mcpModeLimitHeader: true, linkFence: true, linkClientPairing: true, linkPairingForLink: true };

    const unknown = (await rejection(call("peerLinks.pairClient", { environmentId: "openseek-nobody-0001" }))) as PeerLinkError;
    expect(unknown.reason).toBe("unknown_link");
    await links.unlink(b.id);
  });

  test("answerRequest links through the card and records the outcome", async () => {
    const cards = new Map<string, { linkStatus: string }>([["item-1", { linkStatus: "pending" }], ["item-2", { linkStatus: "pending" }]]);
    const recorded: LinkRequestOutcome[] = [];
    const withCards = peerLinkHandlers({
      links,
      linkRequests: {
        read: async (_thread, item) => cards.get(item),
        record: async (_thread, item, outcome) => {
          recorded.push(outcome);
          cards.set(item, { linkStatus: outcome.linkStatus });
        },
      },
    }) as Record<string, (payload: unknown, c: typeof ctx) => Promise<unknown>>;
    await withCards["peerLinks.answerRequest"]!(
      { threadId: "t", turnItemId: "item-1", answer: { type: "link", urls: [b.base], access: "auto", pairingCode: peerCode(b) } },
      ctx,
    );
    expect(recorded[0]).toMatchObject({ linkStatus: "linked", linkedEnvironmentId: b.id, linkedLabel: "Bravo", linkedAccess: "auto" });
    const again = (await rejection(withCards["peerLinks.answerRequest"]!({ threadId: "t", turnItemId: "item-1", answer: { type: "decline" } }, ctx))) as PeerLinkRequestError;
    expect(again).toBeInstanceOf(PeerLinkRequestError);
    expect(again.reason).toBe("already_answered");
    await withCards["peerLinks.answerRequest"]!({ threadId: "t", turnItemId: "item-2", answer: { type: "use-existing", environmentId: b.id } }, ctx);
    expect(recorded[1]).toMatchObject({ linkStatus: "linked", linkedEnvironmentId: b.id });
    const missing = (await rejection(call("peerLinks.answerRequest", { threadId: "t", turnItemId: "x", answer: { type: "decline" } }))) as PeerLinkRequestError;
    expect(missing.reason).toBe("not_found");
    await links.unlink(b.id);
  });

  test("thread relay RPCs fail typed", async () => {
    await links.link({ url: b.base, pairingCode: peerCode(b), access: "auto" });
    const page = (await rejection(call("peerLinks.threadHistoryPage", { environmentId: b.id, threadId: "t", cursor: "c" }))) as PeerLinkThreadReadError;
    expect(page).toBeInstanceOf(PeerLinkThreadReadError);
    expect(page.reason).toBe("incompatible");
    expect(page.label).toBe("Bravo");
    const stream = handlers["peerLinks.subscribeThread"]!({ environmentId: "nope", threadId: "t" }, ctx) as AsyncIterable<unknown>;
    const streamError = (await rejection((async () => {
      for await (const _ of stream) break;
    })())) as PeerLinkThreadReadError;
    expect(streamError.reason).toBe("unknown_link");
    await links.unlink(b.id);
  });

  test("a peer that stops answering lists as unreachable and fails a call as unreachable", async () => {
    await links.link({ url: b.base, pairingCode: peerCode(b), access: "auto" });
    b.stop();
    const [summary] = await links.list();
    expect(summary?.status).toBe("unreachable");
    const error = (await rejection(mcp.call({ environmentId: b.id, tool: "openseek_echo", arguments: {}, limits: { runtimeMode: "auto", interactionMode: "default" } }))) as PeerMcpError;
    expect(error.code).toBe("unreachable");
    expect(await links.unlink(b.id)).toEqual({ removed: true, endedThere: false });
  });
});
