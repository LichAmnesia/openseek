import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AccessStore, PAIRING_LINK_TTL_MS } from "../../src/auth/access.ts";
import { lanAddresses } from "../../src/auth/http.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";

const dir = mkdtempSync(join(tmpdir(), "access-"));
let clock = Date.now();
const store = new AccessStore(join(dir, "access.json"), () => clock);
const info = { environmentId: "env-access", label: "T", serverVersion: "0.1.14", cwd: dir };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: { "server.probe": async () => ({ serverTime: "now" }) },
  access: { store },
  // Bind loopback only, but let each test say where a request came from.
  networkHost: "127.0.0.1",
  peerAddress: (request) => request.headers.get("x-test-peer") ?? "127.0.0.1",
});
afterAll(() => server.stop(true));

const REMOTE = "192.168.1.50";
const base = () => `http://127.0.0.1:${server.port}`;
const call = (path: string, init: RequestInit & { peer?: string; cookie?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.peer) headers.set("x-test-peer", init.peer);
  if (init.cookie) headers.set("cookie", init.cookie);
  // biome-ignore lint/suspicious/noExplicitAny: test reads of wire JSON.
  return fetch(`${base()}${path}`, { ...init, headers }) as Promise<Omit<Response, "json"> & { json(): Promise<any> }>;
};
const post = (path: string, body: unknown, init: { peer?: string; cookie?: string } = {}) =>
  call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, ...init });
const cookieOf = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? "";

describe("environment access", () => {
  test("this machine needs no pairing; an unpaired network caller gets only the shell", async () => {
    expect((await (await call("/api/auth/session")).json()).authenticated).toBe(true);
    const remote = await (await call("/api/auth/session", { peer: REMOTE })).json();
    expect(remote).toMatchObject({ authenticated: false, auth: { policy: "loopback-browser" } });
    expect((await call("/healthz", { peer: REMOTE })).status).toBe(200);
    expect((await call("/api/assets/x/y", { peer: REMOTE })).status).toBe(401);
    expect((await post("/api/auth/pairing-token", {}, { peer: REMOTE })).status).toBe(401);
    // The RPC socket refuses the upgrade too.
    expect((await call("/ws", { peer: REMOTE, headers: { upgrade: "websocket", connection: "upgrade" } })).status).toBe(401);
  });

  test("a pairing link works once and expires", async () => {
    const link = await (await post("/api/auth/pairing-token", { label: "Phone" })).json();
    expect(link.credential).toMatch(/^[2-9A-HJ-NP-Z]{12}$/);
    const paired = await post("/api/auth/browser-session", { credential: link.credential }, { peer: REMOTE });
    expect(paired.status).toBe(200);
    expect(paired.headers.get("set-cookie")).toContain("HttpOnly");
    const cookie = cookieOf(paired);
    const session = await (await call("/api/auth/session", { peer: REMOTE, cookie })).json();
    expect(session).toMatchObject({ authenticated: true, sessionMethod: "browser-session-cookie" });
    // Used once: a second exchange fails.
    expect((await post("/api/auth/browser-session", { credential: link.credential }, { peer: REMOTE })).status).toBe(401);
    // Expired: an unused link stops working after its lifetime.
    const late = await (await post("/api/auth/pairing-token", {})).json();
    clock += PAIRING_LINK_TTL_MS + 1;
    expect((await post("/api/auth/browser-session", { credential: late.credential }, { peer: REMOTE })).status).toBe(401);
    clock = Date.now();
    // Only hashes reach the disk, and only the owner may read the file.
    const file = await Bun.file(join(dir, "access.json")).text();
    expect(file).not.toContain(link.credential);
    expect(file).not.toContain(cookie.split("=")[1]!);
    expect(statSync(join(dir, "access.json")).mode & 0o077).toBe(0);
  });

  test("revoking a session cuts its requests and its open socket", async () => {
    const link = await (await post("/api/auth/pairing-token", {})).json();
    const cookie = cookieOf(await post("/api/auth/browser-session", { credential: link.credential }, { peer: REMOTE }));
    const { sessionId } = await (await call("/api/auth/session", { peer: REMOTE, cookie })).json();
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { cookie, "x-test-peer": REMOTE },
    } as never);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    expect(store.snapshot().clientSessions.find((s) => s.sessionId === sessionId)?.connected).toBe(true);
    // A second socket that closes leaves the session connected through the first.
    const second = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { cookie, "x-test-peer": REMOTE } } as never);
    await new Promise((resolve) => (second.onopen = resolve));
    second.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.snapshot().clientSessions.find((s) => s.sessionId === sessionId)?.connected).toBe(true);
    const closed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));
    expect(await (await post("/api/auth/clients/revoke", { sessionId })).json()).toEqual({ revoked: true });
    expect(await closed).toBe(4401);
    expect(store.snapshot().clientSessions.find((s) => s.sessionId === sessionId)).toBeUndefined();
    expect((await call("/api/auth/session", { peer: REMOTE, cookie }).then((r) => r.json())).authenticated).toBe(false);
    expect((await post("/api/auth/pairing-token", {}, { peer: REMOTE, cookie })).status).toBe(401);
  });

  test("a paired browser cannot hand out scopes it lacks", async () => {
    const link = await (await post("/api/auth/pairing-token", { scopes: ["orchestration:read", "access:write"] })).json();
    const cookie = cookieOf(await post("/api/auth/browser-session", { credential: link.credential }, { peer: REMOTE }));
    const next = await post("/api/auth/pairing-token", { scopes: ["orchestration:read", "terminal:operate"] }, { peer: REMOTE, cookie });
    expect(next.status).toBe(200);
    const created = await next.json();
    const granted = store.snapshot().pairingLinks.find((l) => l.id === created.id);
    expect(granted?.permissions).toEqual(["orchestration:read"]);
    // Changing network access needs environment:maintain, which it lacks.
    expect((await post("/api/openseek/network-access", { mode: "network-accessible" }, { peer: REMOTE, cookie })).status).toBe(403);
  });

  test("Host and Origin checks hold with network access on", async () => {
    const evil = await call("/api/auth/session", { headers: { host: "evil.example" } });
    expect(evil.status).toBe(403);
    const lan = lanAddresses().find((entry) => !entry.address.includes(":"))?.address;
    if (lan) expect((await call("/api/auth/session", { headers: { host: `${lan}:${server.port}` } })).status).toBe(403);

    const on = await (await post("/api/openseek/network-access", { mode: "network-accessible" })).json();
    expect(on.state.mode).toBe("network-accessible");
    expect(on.endpoints[0].reachability).toBe("loopback");
    expect((await (await call("/api/auth/session", { peer: REMOTE })).json()).auth.policy).toBe("remote-reachable");
    if (lan) {
      expect((await call("/api/auth/session", { headers: { host: `${lan}:${server.port}` } })).status).toBe(200);
      const crossSite = await call("/api/auth/session", {
        headers: { host: `${lan}:${server.port}`, origin: "http://evil.example" },
      });
      expect(crossSite.status).toBe(403);
    }
    expect((await call("/api/auth/session", { headers: { host: "evil.example" } })).status).toBe(403);
    await post("/api/openseek/network-access", { mode: "local-only" });
    expect(store.exposure).toBe("local-only");
    expect(new AccessStore(join(dir, "access.json")).exposure).toBe("local-only");
  });
});
