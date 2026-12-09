// The local device hub (expo-device-hub), run as upstream's LocalDeviceHost runs it: on a free
// loopback port, requiring the session token it prints, with its own state folder. Only this
// server talks to it; the panel reaches it through the /api/device-hub proxy.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";

import type { ToolPaths } from "./toolchain.ts";

const TOKEN_PATTERN = /\btoken=([\w.~-]+)/;
const READY_TIMEOUT_MS = 30_000;

export interface RunningHub {
  readonly origin: string;
  readonly token: string;
  readonly pid: number;
  readonly nodePath: string;
  readonly helpers: { readonly serveSimAxSettings: string | null; readonly serveSimCli: string | null };
  stop(): void;
  /** Resolves when the hub process exits. */
  readonly exited: Promise<number | null>;
}

/** A Node.js binary on PATH: the hub's native modules are built for Node, not Bun. */
export function findNode(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, process.platform === "win32" ? "node.exe" : "node");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The Android SDK root the hub and adb use: ANDROID_HOME, ANDROID_SDK_ROOT, or the usual install. */
export function androidSdk(env: NodeJS.ProcessEnv = process.env): { root: string | null; adb: boolean; emulator: boolean } {
  const roots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(env.HOME ?? "", "Library", "Android", "sdk"), "/opt/homebrew/share/android-commandlinetools"];
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    const adb = existsSync(join(root, "platform-tools", "adb"));
    const emulator = existsSync(join(root, "emulator", "emulator"));
    if (adb || emulator) return { root, adb, emulator };
  }
  return { root: null, adb: false, emulator: false };
}

export function hasXcrun(): boolean {
  if (process.platform !== "darwin") return false;
  return spawnSync("xcrun", ["--find", "simctl"], { stdio: "ignore" }).status === 0;
}

/** The environment hub and device commands run with: the SDK's tools on PATH. */
export function deviceEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sdk = androidSdk(env);
  if (!sdk.root) return env;
  const extra = [join(sdk.root, "platform-tools"), join(sdk.root, "emulator")];
  return { ...env, ANDROID_HOME: sdk.root, ANDROID_SDK_ROOT: sdk.root, PATH: [...extra, env.PATH ?? ""].join(delimiter) };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

export async function startHub(options: { hub: ToolPaths; stateDir: string; nodePath: string; cwd: string }): Promise<RunningHub> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const hubState = join(options.stateDir, "hub");
  mkdirSync(hubState, { recursive: true, mode: 0o700 });
  const child: ChildProcess = spawn(
    options.nodePath,
    [
      options.hub.entryPath,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      // Only this server, which reads the token the hub prints, talks to the hub.
      "--require-token",
      "--hide-sidebar",
      "--hide-boot-device",
      ...(process.platform === "darwin" ? [] : ["--platform", "android"]),
    ],
    {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...deviceEnvironment(), EXPO_DEVICE_HUB_STATE_DIR: hubState },
    },
  );
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let output = "";
  const token = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The device hub did not start: ${output.slice(-500)}`)), READY_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = TOKEN_PATTERN.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    void exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`The device hub exited (${code}): ${output.replace(TOKEN_PATTERN, "token=<redacted>").slice(-500)}`));
    });
  });
  // Keep draining its output so the pipe never fills.
  child.stdout?.resume();
  child.stderr?.resume();
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const ready = await fetch(`${origin}/readyz`, { headers: { authorization: `Bearer ${token}` } }).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const serveSim = join(options.hub.installDir, "node_modules", "expo-device-hub", "vendor", "serve-sim", "dist");
  const ax = join(serveSim, "simax", "serve-sim-ax-settings");
  const cli = join(serveSim, "serve-sim.js");
  return {
    origin,
    token,
    pid: child.pid ?? -1,
    nodePath: options.nodePath,
    helpers: { serveSimAxSettings: existsSync(ax) ? ax : null, serveSimCli: existsSync(cli) ? cli : null },
    stop: () => {
      if (child.exitCode === null) child.kill("SIGTERM");
    },
    exited,
  };
}
