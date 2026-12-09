import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appCandidates, findApp, parseGuiServeArgs, serveUrl, startGuiServe } from "../src/gui.ts";

test("gui serve args", () => {
  expect(parseGuiServeArgs([])).toEqual({ port: 0, open: true });
  expect(parseGuiServeArgs(["--port", "4777", "--no-open", "--db", "/tmp/x.sqlite"])).toEqual({
    port: 4777,
    open: false,
    dbPath: "/tmp/x.sqlite",
  });
  expect(() => parseGuiServeArgs(["--port", "abc"])).toThrow("invalid --port");
  expect(() => parseGuiServeArgs(["--bogus"])).toThrow("unknown argument");
});

test("app discovery prefers the repo bundle, then /Applications", () => {
  const c = appCandidates("/repo", "/Users/me");
  expect(c[0]).toBe("/repo/packages/gui-app/src-tauri/target/release/bundle/macos/OpenSeek.app");
  expect(findApp((p) => p === "/Applications/OpenSeek.app", c)).toBe("/Applications/OpenSeek.app");
  expect(findApp(() => false, c)).toBeUndefined();
});

test("serve URL carries ws url and token in the hash only", () => {
  const url = new URL(serveUrl("http://127.0.0.1:5000/", "ws://127.0.0.1:5000/ws", "abc"));
  expect(url.pathname).toBe("/");
  expect(url.search).toBe("");
  const hash = new URLSearchParams(url.hash.slice(1));
  expect(hash.get("ws")).toBe("ws://127.0.0.1:5000/ws");
  expect(hash.get("token")).toBe("abc");
});

test("gui serve runs the server and serves health + the web app route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openseek-gui-serve-"));
  const running = await startGuiServe({ port: 0, open: false, dbPath: join(dir, "gui.sqlite") });
  try {
    const url = new URL(running.url);
    const health = await fetch(`${url.origin}/healthz`);
    expect(health.status).toBe(200);
    const environment = await fetch(`${url.origin}/.well-known/t3/environment`);
    expect(environment.status).toBe(200);
    expect(((await environment.json()) as { environmentId?: string }).environmentId).toBeDefined();
    // The page route is served by the static handler (index.html, or a 404 hint when unbuilt).
    const page = await fetch(`${url.origin}/`);
    expect([200, 404]).toContain(page.status);
    // Same-origin environment: /ws takes no token, and a plain GET is not an upgrade.
    const plain = await fetch(`${url.origin}/ws`);
    expect(plain.status).toBe(400);
  } finally {
    await running.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
