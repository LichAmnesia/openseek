// S-1 acceptance on a real Mac: the broker's Chrome (outside the sandbox) serves a client that runs under the
// actual worker Seatbelt profile. Skipped without Chrome or sandbox-exec, or inside a sandbox (Chrome would die).
import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildSandboxSpec, SANDBOX_EXEC, sandboxAvailable, sandboxProfile } from "../src/agent/sandbox.ts";
import { chromeBroker, chromePath } from "../src/fleet/browser.ts";

const usable = chromePath() !== null && sandboxAvailable() && !process.env.OPENSEEK_SANDBOXED;
const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

const CHILD = `
// Plays the QA worker's browser driver: CDP over the network, nothing else.
import { writeFileSync, rmSync } from "node:fs";
const [outside, inside, page] = process.argv.slice(2);
const ws = new WebSocket(process.env.FLEET_CDP_URL);
let id = 0;
const pending = new Map();
const events = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result); }
  else events.push(d);
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws error")); });
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const i = ++id;
  pending.set(i, { resolve, reject });
  ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Page.enable", {}, sessionId);
await send("Network.enable", {}, sessionId);
await send("Page.navigate", { url: page }, sessionId);
for (let i = 0; i < 300 && !events.some((e) => e.method === "Page.loadEventFired" && e.sessionId === sessionId); i++) await Bun.sleep(50);
const evald = await send("Runtime.evaluate", { expression: "JSON.stringify({title: document.title, sub: window.__sub, img: document.images[0] && document.images[0].naturalWidth})", returnByValue: true }, sessionId);
const responses = events.filter((e) => e.method === "Network.responseReceived").map((e) => [new URL(e.params.response.url).pathname, e.params.response.status]);
let outsideWrite = "ok";
try { writeFileSync(outside, "escaped"); } catch (e) { outsideWrite = e.code; }
let insideWrite = "ok";
try { writeFileSync(inside, "fine"); } catch (e) { insideWrite = e.code; }
console.log(JSON.stringify({ page: JSON.parse(evald.result.value), responses, outsideWrite, insideWrite, sandboxed: process.env.OPENSEEK_SANDBOXED }));
ws.close();
process.exit(0);
`;

const chromeProcs = (dir: string) => {
  const out = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).stdout;
  return out.split("\n").filter((l) => l.includes(dir));
};

test.skipIf(!usable)(
  "a worker under the real sandbox drives the broker's Chrome: page + subresources load, writes outside stay EPERM, nothing survives stop",
  async () => {
    const hits: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        if (path === "/") return new Response('<!doctype html><title>preview</title><script src="/a.js"></script><img src="/i.svg">', { headers: { "content-type": "text/html" } });
        if (path === "/a.js") return new Response("window.__sub = 42;", { headers: { "content-type": "text/javascript" } });
        if (path === "/i.svg") return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>', { headers: { "content-type": "image/svg+xml" } });
        return new Response("nope", { status: 404 });
      },
    });
    const broker = chromeBroker();
    const proc = broker.spawn();
    try {
      const cdp = await proc.ready;
      expect(cdp).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
      const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-worker-root-")));
      tmp.push(root);
      const script = join(root, "child.ts");
      writeFileSync(script, CHILD);
      const outside = join(homedir(), `.fleet-sandbox-probe-${process.pid}`);
      tmp.push(outside);
      const profile = sandboxProfile(buildSandboxSpec({ cwd: root, writeRoots: [], dbPath: join(root, "agent.sqlite") }));
      // perl alarm survives exec: a wedged child dies instead of hanging the suite.
      const argv = ["perl", "-e", "alarm shift; exec @ARGV or die", "45", SANDBOX_EXEC, "-p", profile, process.execPath, script, outside, join(root, "ok.txt"), `http://127.0.0.1:${server.port}/`];
      const child = Bun.spawn(argv, {
        cwd: root,
        env: { ...process.env, FLEET_CDP_URL: cdp, FLEET_CHROME_PID: String(proc.pid), OPENSEEK_SANDBOXED: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const code = await child.exited;
      if (code !== 0) throw new Error(`child exit ${code}\n${err}\n${out}`);
      const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
      console.log("[real chrome/sandbox]", JSON.stringify({ ...r, helpers: chromeProcs(proc.userDataDir).length }));
      expect(r.page).toEqual({ title: "preview", sub: 42, img: 7 });
      expect(r.responses).toEqual(expect.arrayContaining([["/", 200], ["/a.js", 200], ["/i.svg", 200]]));
      expect(hits).toEqual(expect.arrayContaining(["/", "/a.js", "/i.svg"]));
      expect(r.outsideWrite).toBe("EPERM");
      expect(existsSync(outside)).toBe(false);
      expect(r.insideWrite).toBe("ok");
      expect(chromeProcs(proc.userDataDir).length).toBeGreaterThan(1); // browser + helpers: what stop has to catch
    } finally {
      await broker.stop(proc.pid, proc.userDataDir);
      server.stop(true);
    }
    expect(chromeProcs(proc.userDataDir)).toEqual([]);
    expect(existsSync(proc.userDataDir)).toBe(false);
    // Stopping again (a restart reconciling a stale row) is harmless, and an unknown pid is not signalled.
    await broker.stop(proc.pid, proc.userDataDir);
  },
  90_000,
);

test("Chrome path: FLEET_CHROME wins, and a wrong one is not silently replaced", () => {
  const f = join(realpathSync(tmpdir()), `fake-chrome-${process.pid}`);
  writeFileSync(f, "");
  tmp.push(f);
  expect(chromePath({ FLEET_CHROME: f })).toBe(f);
  expect(chromePath({ FLEET_CHROME: "/nonexistent/chrome" })).toBeNull();
});

test("a broken Chrome rejects ready with its exit, and stop cleans the temp dir", async () => {
  const f = join(realpathSync(mkdtempSync(join(tmpdir(), "fleet-bad-chrome-"))), "chrome");
  tmp.push(f);
  writeFileSync(f, "#!/bin/sh\necho boom >&2\nexit 3\n", { mode: 0o755 });
  const broker = chromeBroker({ FLEET_CHROME: f });
  const proc = broker.spawn();
  await expect(proc.ready).rejects.toThrow(/exited early.*boom/s);
  await broker.stop(proc.pid, proc.userDataDir);
  expect(existsSync(proc.userDataDir)).toBe(false);
});

test("stop never signals a recorded pid that is not this Chrome", async () => {
  const f = join(realpathSync(mkdtempSync(join(tmpdir(), "fleet-pid-reuse-"))), "x");
  tmp.push(f);
  // A live group leader with an unrelated command line stands in for a reused pid.
  const bystander = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pid = bystander.pid ?? 0;
  try {
    await chromeBroker().stop(pid, join(tmpdir(), "fleet-chrome-gone-for-years"));
    await Bun.sleep(100);
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
  } finally {
    bystander.kill("SIGKILL");
  }
});
