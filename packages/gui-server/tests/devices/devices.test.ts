import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { androidShellWord, type DeviceRunner, runDeviceAction, textSizeFromIos } from "../../src/devices/actions.ts";
import type { RunningHub } from "../../src/devices/hub.ts";
import { deviceHubProxy } from "../../src/devices/proxy.ts";
import { DeviceService } from "../../src/devices/service.ts";
import { DeviceServiceState } from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { startUpstreamServer } from "../../src/rpc/app.ts";

const TOKEN = "hub-token-123";
const dir = mkdtempSync(join(tmpdir(), "devices-"));

// A stand-in for expo-device-hub: token-checked, records what it was sent.
const seen: Array<{ method: string; path: string; headers: Headers; body: string }> = [];
const simulators = [
  { id: "SIM-1", name: "iPhone Test", version: "iOS 26.0", platform: "ios", booted: false, physical: false },
];
const fakeHub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === "/api/devices/ws" && server.upgrade(request)) return undefined;
    const body = request.method === "GET" ? "" : await request.text();
    seen.push({ method: request.method, path: `${url.pathname}${url.search}`, headers: request.headers, body });
    if (url.pathname === "/api/devices") return Response.json({ simulators, emulators: [] });
    if (url.pathname === "/api/devices/boot") {
      simulators[0]!.booted = true;
      return Response.json({ ok: true, id: "SIM-1" });
    }
    if (url.pathname === "/vendor/serve-sim/grid/api/start") return Response.json({ ok: true });
    if (url.pathname === "/vendor/serve-sim/grid/api/shutdown") {
      simulators[0]!.booted = false;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/vendor/serve-sim/api") {
      return new Response("{}", {
        headers: { "content-type": "application/json", "set-cookie": "hub=1", "clear-site-data": '"*"' },
      });
    }
    return new Response("missing", { status: 404 });
  },
  websocket: {
    message(ws, message) {
      ws.send(`echo:${message}`);
    },
  },
});
afterAll(() => fakeHub.stop(true));
const hubOrigin = `http://127.0.0.1:${fakeHub.port}`;

const commands: Array<{ command: string; args: readonly string[]; stdin?: string }> = [];
const run: DeviceRunner = async (command, args, options) => {
  commands.push({ command, args, ...(options?.stdin === undefined ? {} : { stdin: options.stdin }) });
  if (command === "xcrun" && args[1] === "ui" && args[3] === "appearance") return { code: 0, stdout: "dark\n", stderr: "" };
  if (command === "xcrun" && args[1] === "ui" && args[3] === "content_size") return { code: 0, stdout: "extra-extra-large\n", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

let settingsValue = { enabled: false, agentAccessEnabled: false, onboardingCompleted: false };
let hubStarts = 0;
const fakeRunning = (): RunningHub => ({
  origin: hubOrigin,
  token: TOKEN,
  pid: -1,
  nodePath: "/usr/bin/node",
  helpers: { serveSimAxSettings: "/helpers/ax", serveSimCli: "/helpers/serve-sim.js" },
  stop: () => undefined,
  exited: new Promise(() => undefined),
});
const service = new DeviceService({
  toolsDir: join(dir, "tools"),
  stateDir: join(dir, "state"),
  settings: {
    read: () => settingsValue,
    write: (patch) => {
      settingsValue = {
        enabled: patch.enableDeviceSupport ?? settingsValue.enabled,
        agentAccessEnabled: patch.enableAgentDeviceAccess ?? settingsValue.agentAccessEnabled,
        onboardingCompleted: patch.deviceOnboardingCompleted ?? settingsValue.onboardingCompleted,
      };
    },
  },
  run,
  ensureHubTool: async () => ({ installDir: dir, entryPath: "cli.mjs", sentinelPath: "x" }),
  startHub: async () => {
    hubStarts++;
    return fakeRunning();
  },
  platforms: () => [
    { platform: "ios", available: true },
    { platform: "android", available: false, reason: "no SDK" },
  ],
});

// biome-ignore lint/suspicious/noExplicitAny: test reads of wire state.
const state = (value: unknown) => value as any;

describe("device service", () => {
  test("stays off, and starts no hub, until device support is turned on", async () => {
    const off = state(await service.list());
    expect(off).toMatchObject({ hostStatus: "disabled", devices: [], hubBasePath: "/api/device-hub", supportsEasHosts: false });
    expect(off.hosts[0]).toMatchObject({ id: "local", kind: "local", label: "This machine" });
    expect(hubStarts).toBe(0);
    expect(service.endpoint()).toBeNull();
    await expect(service.open({ threadId: "t1", deviceId: "SIM-1", platform: "ios" })).rejects.toMatchObject({
      _tag: "DeviceHostUnavailableError",
    });
  });

  test("turning it on starts the hub and lists its devices", async () => {
    const on = state(await service.configure({ enabled: true, onboardingCompleted: true }));
    expect(settingsValue).toMatchObject({ enabled: true, onboardingCompleted: true });
    expect(on).toMatchObject({ hostStatus: "ready", onboardingCompleted: true });
    expect(on.devices).toEqual([
      { hostId: "local", id: "SIM-1", platform: "ios", name: "iPhone Test", version: "iOS 26.0", booted: false, physical: false },
    ]);
    expect(hubStarts).toBe(1);
    expect(service.endpoint()).toEqual({ origin: hubOrigin, token: TOKEN });
    // Every published state decodes as the contract's DeviceServiceState.
    expect(() => Schema.decodeUnknownSync(DeviceServiceState)(service.snapshot())).not.toThrow();
  });

  test("open boots, attaches the stream and records a session; close shuts it down", async () => {
    const pushed: unknown[] = [];
    const off = service.subscribe((value) => pushed.push(value));
    const session = await service.open({ threadId: "t1", deviceId: "SIM-1", platform: "ios" });
    expect(session).toMatchObject({ threadId: "t1", hostId: "local", deviceId: "SIM-1", platform: "ios" });
    const paths = seen.map((entry) => entry.path);
    expect(paths).toContain("/api/devices/boot");
    expect(paths).toContain("/vendor/serve-sim/grid/api/start");
    expect(JSON.parse(seen.find((entry) => entry.path === "/api/devices/boot")!.body)).toEqual({ platform: "ios", id: "SIM-1", name: "iPhone Test" });
    // The panel saw the device booting, then booted with a session.
    expect(pushed.some((value) => state(value).bootingDevices?.length === 1)).toBe(true);
    const after = state(service.snapshot());
    expect(after.bootingDevices).toEqual([]);
    expect(after.sessions).toHaveLength(1);
    expect(after.devices[0].booted).toBe(true);
    // An Android open is refused when the platform is unavailable.
    await expect(service.open({ threadId: "t1", deviceId: "emu", platform: "android" })).rejects.toMatchObject({
      _tag: "DevicePlatformUnavailableError",
    });
    await service.close({ threadId: "t1", shutdown: true });
    expect(seen.map((entry) => entry.path)).toContain("/vendor/serve-sim/grid/api/shutdown");
    expect(state(service.snapshot()).sessions).toEqual([]);
    expect(state(service.snapshot()).devices[0].booted).toBe(false);
    off();
  });

  test("actions run fixed simctl commands and return the device's settings", async () => {
    commands.length = 0;
    const detail = await service.action({ deviceId: "SIM-1", type: "setTextSize", value: "large" } as never);
    expect(commands[0]).toEqual({ command: "xcrun", args: ["simctl", "ui", "SIM-1", "content_size", "extra-extra-large"] });
    expect(detail).toMatchObject({ hostId: "local", deviceId: "SIM-1", settings: { appearance: "dark", textSize: "large" }, foregroundApp: null });
    commands.length = 0;
    await service.action({ deviceId: "SIM-1", type: "sendPush", appId: "com.example", payload: "hi" } as never);
    expect(commands[0]).toMatchObject({ args: ["simctl", "push", "SIM-1", "com.example", "-"], stdin: '{"aps":{"alert":"hi"}}' });
    await expect(service.action({ deviceId: "SIM-1", type: "shake" } as never)).rejects.toMatchObject({
      _tag: "DeviceActionUnavailableError",
    });
    await expect(service.detail({ deviceId: "nope" })).rejects.toMatchObject({ _tag: "DeviceNotFoundError" });
    await expect(service.detail({ hostId: "ssh-box", deviceId: "SIM-1" })).rejects.toMatchObject({ _tag: "DeviceHostUnavailableError" });
  });

  test("turning it off stops the hub and drops devices and sessions", async () => {
    const off = state(await service.configure({ enabled: false }));
    expect(off).toMatchObject({ hostStatus: "disabled", devices: [], sessions: [] });
    expect(service.endpoint()).toBeNull();
  });
});

describe("device actions", () => {
  test("android words are quoted for the device shell", async () => {
    expect(androidShellWord("com.example.app")).toBe("com.example.app");
    expect(androidShellWord("https://x.test/?a=1&b='2'")).toBe("'https://x.test/?a=1&b='\\''2'\\'''");
    commands.length = 0;
    const host = { run, nodePath: "node", helpers: { serveSimAxSettings: null, serveSimCli: null } };
    await runDeviceAction(host, "android", { deviceId: "emulator-5554", type: "openUrl", url: "app://x?y=1&z=2" } as never);
    expect(commands[0]!.args).toEqual(["-s", "emulator-5554", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "'app://x?y=1&z=2'"]);
    // iOS accessibility toggles need serve-sim's helper.
    await expect(runDeviceAction(host, "ios", { deviceId: "S", type: "setToggle", setting: "voiceOver", value: true } as never)).rejects.toMatchObject({
      reason: "helper_missing",
    });
    expect(textSizeFromIos("accessibility-medium")).toBe("extra-large");
  });
});

describe("device hub proxy", () => {
  let running = true;
  const proxy = deviceHubProxy({ hub: () => (running ? { origin: hubOrigin, token: TOKEN } : null) });
  const server = startUpstreamServer({
    host: "127.0.0.1",
    port: 0,
    info: { environmentId: "env-dev", label: "T", serverVersion: "0.1.14", cwd: dir },
    handlers: {},
    routes: (request, pathname) => proxy.route(request, pathname),
    sockets: { "/api/device-hub/": proxy.socket },
  });
  afterAll(() => server.stop(true));
  const base = () => `http://127.0.0.1:${server.port}/api/device-hub`;

  test("forwards allowed paths with the hub's token, never the caller's credentials", async () => {
    seen.length = 0;
    const response = await fetch(`${base()}/vendor/serve-sim/api?wsTicket=secret&hostId=local&x=1`, {
      headers: { cookie: "openseek_session=abc", authorization: "Bearer caller" },
    });
    expect(response.status).toBe(200);
    const sent = seen.at(-1)!;
    expect(sent.path).toBe("/vendor/serve-sim/api?x=1");
    expect(sent.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(sent.headers.get("cookie")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("clear-site-data")).toBeNull();
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("refuses paths and methods outside the allowlist", async () => {
    seen.length = 0;
    expect((await fetch(`${base()}/api/devices/boot`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${base()}/vendor/serve-sim/exec`)).status).toBe(404);
    expect((await fetch(`${base()}/api/devices`, { method: "POST", body: "{}" })).status).toBe(405);
    expect(seen).toEqual([]);
  });

  test("websockets pass through to the hub", async () => {
    const ws = new WebSocket(`${base().replace("http", "ws")}/api/devices/ws`);
    const reply = await new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send("ping");
      ws.onmessage = (event) => resolve(String(event.data));
      ws.onerror = () => reject(new Error("socket failed"));
    });
    expect(reply).toBe("echo:ping");
    ws.close();
    // A socket path outside the allowlist is not upgraded.
    expect((await fetch(`${base()}/vendor/other/ws`, { headers: { upgrade: "websocket", connection: "upgrade" } })).status).toBe(404);
  });

  test("answers 503 while the hub is not running", async () => {
    running = false;
    expect((await fetch(`${base()}/api/devices`)).status).toBe(503);
    running = true;
  });
});
