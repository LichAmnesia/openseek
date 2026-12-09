import { afterAll, expect, test } from "bun:test";

import { startUpstreamServer } from "../../src/rpc/app.ts";

const info = { environmentId: "env", label: "test", serverVersion: "0", cwd: "/" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: {} });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

// fetch() always sends the URL's own Host; the rebinding case below writes raw HTTP instead.
const call = (path: string, headers: Record<string, string>, method = "GET") =>
  fetch(`${base}${path}`, { method, headers });

test("same-origin and origin-less requests pass", async () => {
  expect((await call("/api/auth/session", {})).status).toBe(200);
  expect((await call("/api/auth/session", { origin: base })).status).toBe(200);
});

test("cross-site origins are refused, the socket included", async () => {
  expect((await call("/api/auth/session", { origin: "https://evil.example" })).status).toBe(403);
  const ws = await call("/ws", {
    origin: "https://evil.example",
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  });
  expect(ws.status).toBe(403);
});

test("a websocket from a cross-site page never opens", async () => {
  const opened = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { origin: "https://evil.example" },
    } as unknown as string[]);
    ws.onopen = () => { ws.close(); resolve(true); };
    ws.onerror = () => resolve(false);
  });
  expect(opened).toBe(false);
});

test("the Tauri webview origin passes with CORS headers", async () => {
  const res = await call("/api/auth/session", { origin: "tauri://localhost" });
  expect(res.status).toBe(200);
  expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
  const pre = await call(
    "/api/auth/session",
    { origin: "http://tauri.localhost", "access-control-request-headers": "traceparent, b3" },
    "OPTIONS",
  );
  expect(pre.status).toBe(204);
  expect(pre.headers.get("access-control-allow-headers")).toBe("traceparent, b3");
});

test("DNS-rebound host names are refused", async () => {
  const res = await new Promise<string>((resolve) => {
    const sock = Bun.connect({
      hostname: "127.0.0.1",
      port: server.port as number,
      socket: {
        open(s) { s.write("GET /api/auth/session HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"); },
        data(_s, d) { resolve(new TextDecoder().decode(d).split("\r\n")[0] ?? ""); },
      },
    });
    void sock;
  });
  expect(res).toContain("403");
});
