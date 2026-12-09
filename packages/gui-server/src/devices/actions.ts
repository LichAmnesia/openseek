// Typed device actions and the settings read back after them, ported from upstream's
// DeviceActions: fixed simctl / adb command tables, never arbitrary host commands.
import { spawn } from "node:child_process";

import {
  type DeviceActionInput,
  DeviceActionUnavailableError,
  type DeviceForegroundApp,
  DeviceOperationError,
  type DeviceOrientation,
  type DevicePlatform,
  type DeviceSettings,
  type DeviceTextSize,
} from "@openseek-gui/contracts";

import { deviceEnvironment } from "./hub.ts";

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type DeviceRunner = (
  command: string,
  args: readonly string[],
  options?: { stdin?: string; timeoutMs?: number },
) => Promise<RunResult>;

export interface ActionHost {
  readonly run: DeviceRunner;
  readonly nodePath: string;
  readonly helpers: { readonly serveSimAxSettings: string | null; readonly serveSimCli: string | null };
}

const MAX_OUTPUT = 16 * 1024 * 1024;

/** Runs a device command with the SDK tools on PATH; never through a shell. */
export const runDeviceCommand: DeviceRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: deviceEnvironment(),
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString();
    });
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr || String(error) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

type ActionType = DeviceActionInput["type"];

const IOS_ACTIONS: ReadonlySet<ActionType> = new Set([
  "setAppearance",
  "setTextSize",
  "setToggle",
  "setLiquidGlass",
  "setColorFilter",
  "setLocation",
  "clearLocation",
  "setPermission",
  "openUrl",
  "launchApp",
  "terminateApp",
  "sendPush",
]);
const ANDROID_ACTIONS: ReadonlySet<ActionType> = new Set([
  "setAppearance",
  "setTextSize",
  "setToggle",
  "setOrientation",
  "setLocation",
  "clearLocation",
  "setPermission",
  "openUrl",
  "launchApp",
  "terminateApp",
]);
const IOS_TOGGLES = new Set(["reduceMotion", "increaseContrast", "reduceTransparency", "showBorders", "voiceOver"]);
const ANDROID_TOGGLES = new Set(["reduceMotion", "networkEnabled"]);

export function supportsAction(platform: DevicePlatform, input: DeviceActionInput): boolean {
  if (!(platform === "ios" ? IOS_ACTIONS : ANDROID_ACTIONS).has(input.type)) return false;
  if (input.type === "setToggle") return (platform === "ios" ? IOS_TOGGLES : ANDROID_TOGGLES).has(input.setting);
  return true;
}

const unavailable = (operation: string, platform: DevicePlatform, reason: "unsupported" | "helper_missing" = "unsupported") =>
  new DeviceActionUnavailableError({ operation, platform, reason });

async function ok(result: Promise<RunResult>, operation: string): Promise<string> {
  const done = await result;
  if (done.code === 0) return done.stdout;
  throw new DeviceOperationError({ operation, reason: "command_failed", exitCode: done.code, cause: done.stderr.trim().slice(0, 2_000) });
}

const IOS_TEXT_SIZES: Record<DeviceTextSize, string> = {
  small: "small",
  default: "large",
  large: "extra-extra-large",
  "extra-large": "accessibility-large",
};
const ANDROID_TEXT_SIZES: Record<DeviceTextSize, string> = {
  small: "0.85",
  default: "1.0",
  large: "1.15",
  "extra-large": "1.3",
};

export function textSizeFromIos(category: string): DeviceTextSize {
  const entry = (Object.entries(IOS_TEXT_SIZES) as Array<[DeviceTextSize, string]>).find(([, value]) => value === category);
  if (entry) return entry[0];
  if (category.startsWith("accessibility")) return "extra-large";
  if (category === "extra-small" || category === "small" || category === "medium") return "small";
  return category.includes("extra") ? "large" : "default";
}

export function textSizeFromAndroid(scale: number): DeviceTextSize {
  if (scale <= 0.9) return "small";
  if (scale >= 1.25) return "extra-large";
  if (scale >= 1.1) return "large";
  return "default";
}

const IOS_TOGGLE_OPTIONS: Record<string, string> = {
  reduceMotion: "reduce-motion",
  increaseContrast: "increase-contrast",
  reduceTransparency: "reduce-transparency",
  showBorders: "show-borders",
  voiceOver: "voiceover",
};
const IOS_TCC_SERVICES: Record<string, string> = {
  camera: "camera",
  microphone: "microphone",
  photos: "photos",
  contacts: "contacts",
  calendar: "calendar",
  reminders: "reminders",
  location: "location",
  motion: "motion",
  "media-library": "media-library",
  faceid: "faceid",
};
const ANDROID_PERMISSIONS: Record<string, readonly string[]> = {
  camera: ["android.permission.CAMERA"],
  microphone: ["android.permission.RECORD_AUDIO"],
  photos: ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
  contacts: ["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"],
  calendar: ["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"],
  location: ["android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"],
  notifications: ["android.permission.POST_NOTIFICATIONS"],
  motion: ["android.permission.ACTIVITY_RECOGNITION"],
};

// Rotations count from the display's natural orientation, as does the emulator's gravity vector.
const ANDROID_GRAVITY: Record<DeviceOrientation, string> = {
  portrait: "0:9.81:0",
  landscape_left: "9.81:0:0",
  portrait_upside_down: "0:-9.81:0",
  landscape_right: "-9.81:0:0",
};
const ANDROID_ROTATION: Record<DeviceOrientation, string> = {
  portrait: "0",
  landscape_left: "1",
  portrait_upside_down: "2",
  landscape_right: "3",
};
// A landscape-native tablet sits a quarter turn further along.
const ANDROID_LANDSCAPE_NATIVE_ROTATION: Record<DeviceOrientation, DeviceOrientation> = {
  portrait: "landscape_right",
  landscape_left: "portrait",
  portrait_upside_down: "landscape_left",
  landscape_right: "portrait_upside_down",
};

export function isLandscapeNative(wmSize: string | undefined): boolean {
  const size = wmSize ? [...wmSize.matchAll(/size: (\d+)x(\d+)/g)].at(-1) : undefined;
  return size !== undefined && Number(size[1]) > Number(size[2]);
}

// adb shell joins its arguments before the device's shell parses them.
export const androidShellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

export async function runDeviceAction(host: ActionHost, platform: DevicePlatform, input: DeviceActionInput): Promise<void> {
  if (!supportsAction(platform, input)) throw unavailable(input.type, platform);
  if (platform === "ios") await runIos(host, input);
  else await runAndroid(host.run, input);
}

const simctl = (run: DeviceRunner, udid: string, args: readonly string[], operation: string) =>
  ok(run("xcrun", ["simctl", ...args.slice(0, 1), udid, ...args.slice(1)]), operation);

function axSettings(host: ActionHost, udid: string, args: readonly string[]) {
  const helper = host.helpers.serveSimAxSettings;
  if (!helper) throw unavailable("accessibility", "ios", "helper_missing");
  return ok(host.run("xcrun", ["simctl", "spawn", udid, helper, ...args]), "accessibility");
}

async function runIos(host: ActionHost, input: DeviceActionInput): Promise<void> {
  const udid = input.deviceId;
  const { run } = host;
  switch (input.type) {
    case "setAppearance":
      await simctl(run, udid, ["ui", "appearance", input.value], "appearance");
      return;
    case "setTextSize":
      await simctl(run, udid, ["ui", "content_size", IOS_TEXT_SIZES[input.value]], "text size");
      return;
    case "setToggle":
      if (input.setting === "increaseContrast") {
        await simctl(run, udid, ["ui", "increase_contrast", input.value ? "enabled" : "disabled"], "increase contrast");
        return;
      }
      await axSettings(host, udid, ["set", IOS_TOGGLE_OPTIONS[input.setting]!, input.value ? "on" : "off"]);
      return;
    case "setLiquidGlass":
      await axSettings(host, udid, ["set", "liquid-glass", input.value]);
      return;
    case "setColorFilter":
      await axSettings(host, udid, ["set", "color-filter", input.value]);
      return;
    case "setLocation":
      await simctl(run, udid, ["location", "set", `${input.latitude},${input.longitude}`], "location");
      return;
    case "clearLocation":
      await simctl(run, udid, ["location", "clear"], "location");
      return;
    case "setPermission": {
      if (input.permission === "notifications") {
        // simctl has no notification permission; serve-sim edits the BulletinBoard plist.
        const cli = host.helpers.serveSimCli;
        if (!cli) throw unavailable("permission", "ios", "helper_missing");
        await ok(run(host.nodePath, [cli, "permissions", input.decision, input.permission, input.appId, "-d", udid]), "permission");
        return;
      }
      const service = IOS_TCC_SERVICES[input.permission];
      if (!service) throw unavailable("permission", "ios");
      await simctl(run, udid, ["privacy", input.decision, service, input.appId], "permission");
      return;
    }
    case "openUrl":
      await simctl(run, udid, ["openurl", input.url], "open url");
      return;
    case "launchApp":
      await simctl(run, udid, ["launch", input.appId], "launch");
      return;
    case "terminateApp":
      await simctl(run, udid, ["terminate", input.appId], "terminate");
      return;
    case "sendPush": {
      const payload = typeof input.payload === "string" ? { aps: { alert: input.payload } } : input.payload;
      let encoded: string;
      try {
        encoded = JSON.stringify(payload);
      } catch (cause) {
        throw new DeviceOperationError({ operation: "push", reason: "invalid_payload", cause });
      }
      await ok(run("xcrun", ["simctl", "push", udid, input.appId, "-"], { stdin: encoded }), "push");
      return;
    }
    default:
      throw unavailable(input.type, "ios");
  }
}

async function runAndroid(run: DeviceRunner, input: DeviceActionInput): Promise<void> {
  const serial = input.deviceId;
  const adb = (args: readonly string[], operation: string) => ok(run("adb", ["-s", serial, ...args]), operation);
  const shell = (args: readonly string[], operation: string) => adb(["shell", ...args.map(androidShellWord)], operation);
  switch (input.type) {
    case "setAppearance":
      await shell(["cmd", "uimode", "night", input.value === "dark" ? "yes" : "no"], "appearance");
      return;
    case "setTextSize":
      await shell(["settings", "put", "system", "font_scale", ANDROID_TEXT_SIZES[input.value]], "text size");
      return;
    case "setToggle":
      if (input.setting === "networkEnabled") {
        const state = input.value ? "enable" : "disable";
        await shell(["svc", "wifi", state], "network");
        await shell(["svc", "data", state], "network");
        return;
      }
      if (input.setting === "reduceMotion") {
        const scale = input.value ? "0" : "1";
        for (const key of ["animator_duration_scale", "transition_animation_scale", "window_animation_scale"]) {
          await shell(["settings", "put", "global", key, scale], "reduce motion");
        }
        return;
      }
      throw unavailable(input.type, "android");
    case "setOrientation": {
      const wmSize = await shell(["wm", "size"], "orientation").catch(() => undefined);
      const rotation = isLandscapeNative(wmSize) ? ANDROID_LANDSCAPE_NATIVE_ROTATION[input.value] : input.value;
      // Tilting an emulator's accelerometer rotates the captured display; a lock rotates content only.
      if (serial.startsWith("emulator-")) {
        await shell(["settings", "put", "system", "accelerometer_rotation", "1"], "orientation");
        await shell(["cmd", "window", "user-rotation", "free"], "orientation");
        await adb(["emu", "sensor", "set", "acceleration", ANDROID_GRAVITY[rotation]], "orientation");
        return;
      }
      await shell(["cmd", "window", "user-rotation", "lock", ANDROID_ROTATION[rotation]], "orientation");
      return;
    }
    case "setLocation":
      await adb(["emu", "geo", "fix", String(input.longitude), String(input.latitude)], "location");
      return;
    case "clearLocation":
      // The emulator cannot clear its location; the fix stays and the reading refreshes.
      return;
    case "setPermission": {
      const permissions = ANDROID_PERMISSIONS[input.permission];
      if (!permissions) throw unavailable("permission", "android");
      const verb = input.decision === "grant" ? "grant" : "revoke";
      // pm rejects permissions an app does not declare; fail only when none applied.
      const results = await Promise.allSettled(permissions.map((permission) => shell(["pm", verb, input.appId, permission], "permission")));
      const failure = results.find((result) => result.status === "rejected");
      if (failure && !results.some((result) => result.status === "fulfilled")) throw (failure as PromiseRejectedResult).reason;
      return;
    }
    case "openUrl":
      await shell(["am", "start", "-a", "android.intent.action.VIEW", "-d", input.url], "open url");
      return;
    case "launchApp":
      await shell(["monkey", "-p", input.appId, "-c", "android.intent.category.LAUNCHER", "1"], "launch");
      return;
    case "terminateApp":
      await shell(["am", "force-stop", input.appId], "terminate");
      return;
    default:
      throw unavailable(input.type, "android");
  }
}

const quiet = <T>(promise: Promise<T>): Promise<T | undefined> => promise.catch(() => undefined);

const isColorFilter = (value: unknown): value is NonNullable<DeviceSettings["colorFilter"]> =>
  value === "none" || value === "grayscale" || value === "red-green" || value === "green-red" || value === "blue-yellow";

export async function readDeviceDetail(
  host: ActionHost,
  platform: DevicePlatform,
  deviceId: string,
): Promise<{ settings: DeviceSettings; foregroundApp: DeviceForegroundApp | null }> {
  return platform === "ios" ? readIos(host, deviceId) : readAndroid(host.run, deviceId);
}

async function readIos(host: ActionHost, udid: string) {
  const uiValue = (option: string) =>
    quiet(simctl(host.run, udid, ["ui", option], option).then((out) => out.trim().toLowerCase()));
  const [appearance, contentSize, contrast, axRaw] = await Promise.all([
    uiValue("appearance"),
    uiValue("content_size"),
    uiValue("increase_contrast"),
    quiet(Promise.resolve().then(() => axSettings(host, udid, ["status"]))),
  ]);
  let ax: Record<string, string> | undefined;
  try {
    ax = axRaw ? (JSON.parse(axRaw) as Record<string, string>) : undefined;
  } catch {
    ax = undefined;
  }
  const onOff = (value: string | undefined) => (value === "on" ? true : value === "off" ? false : undefined);
  const settings: Record<string, unknown> = {};
  if (appearance === "light" || appearance === "dark") settings.appearance = appearance;
  if (contentSize) settings.textSize = textSizeFromIos(contentSize);
  if (contrast) settings.increaseContrast = contrast === "enabled";
  if (ax) {
    const toggles: Array<[string, string]> = [
      ["reduceMotion", "reduce-motion"],
      ["reduceTransparency", "reduce-transparency"],
      ["showBorders", "show-borders"],
      ["voiceOver", "voiceover"],
    ];
    for (const [key, option] of toggles) {
      const value = onOff(ax[option]);
      if (value !== undefined) settings[key] = value;
    }
    if (ax["liquid-glass"] === "clear" || ax["liquid-glass"] === "tinted") settings.liquidGlass = ax["liquid-glass"];
    if (isColorFilter(ax["color-filter"])) settings.colorFilter = ax["color-filter"];
  }
  return { settings: settings as DeviceSettings, foregroundApp: null };
}

async function readAndroid(run: DeviceRunner, serial: string) {
  const shell = (args: readonly string[]) => quiet(ok(run("adb", ["-s", serial, "shell", ...args]), args[0] ?? "shell").then((out) => out.trim()));
  const [night, fontScale, animator, wifi, focus] = await Promise.all([
    shell(["cmd", "uimode", "night"]),
    shell(["settings", "get", "system", "font_scale"]),
    shell(["settings", "get", "global", "animator_duration_scale"]),
    shell(["settings", "get", "global", "wifi_on"]),
    // API 36 dropped focus from `dumpsys window windows`; the unfiltered dump keeps it.
    shell(["dumpsys", "window"]),
  ]);
  const scale = fontScale && fontScale !== "null" ? Number(fontScale) : Number.NaN;
  const focused = focus?.match(/m(?:CurrentFocus|FocusedApp)=\w+\{[^ ]+ u\d+ ([^/ ]+)\//);
  const settings: Record<string, unknown> = {};
  if (night?.includes("yes")) settings.appearance = "dark";
  else if (night?.includes("no")) settings.appearance = "light";
  if (Number.isFinite(scale)) settings.textSize = textSizeFromAndroid(scale);
  if (animator !== undefined && animator !== "null") settings.reduceMotion = Number(animator) === 0;
  if (wifi === "1" || wifi === "0") settings.networkEnabled = wifi === "1";
  return { settings: settings as DeviceSettings, foregroundApp: focused ? { id: focused[1]! } : null };
}
