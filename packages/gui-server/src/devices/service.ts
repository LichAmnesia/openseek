// device.*: simulators and emulators on this machine through the pinned expo-device-hub, the
// way upstream's DeviceService runs its local host. One host ("This machine"); SSH, EAS and
// Simlock hosts are not offered (supportsEasHosts/supportsSimlockHosts false).
import { join } from "node:path";

import {
  type DeviceActionInput,
  DeviceBootError,
  type DeviceDetail,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  type DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceSession,
  type DeviceSummary,
} from "@openseek-gui/contracts";

import { type ActionHost, type DeviceRunner, readDeviceDetail, runDeviceAction, runDeviceCommand } from "./actions.ts";
import { androidSdk, findNode, hasXcrun, type RunningHub, startHub } from "./hub.ts";
import { DEVICE_HUB_ROUTE_PREFIX, type HubEndpoint } from "./proxy.ts";
import { AGENT_DEVICE, DEVICE_HUB, ensureTool, isInstalled, ToolInstallError, type ToolPaths, toolVersion } from "./toolchain.ts";

export const LOCAL_HOST_ID = "local";
const LOCAL_HOST_LABEL = "This machine";
const LIST_TIMEOUT_MS = 40_000;
const BOOT_TIMEOUT_MS = 120_000;
const ANDROID_BOOT_COMPLETED_TIMEOUT_MS = 180_000;
const ANDROID_WARMUP_TIMEOUT_MS = 60_000;
const SCREENSHOT_TIMEOUT_MS = 20_000;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";

type HostStatus = "disabled" | "idle" | "installing" | "starting" | "ready" | "failed";

export interface DeviceSettingsAccess {
  read(): { enabled: boolean; agentAccessEnabled: boolean; onboardingCompleted: boolean };
  write(patch: { enableDeviceSupport?: boolean; enableAgentDeviceAccess?: boolean; deviceOnboardingCompleted?: boolean }): void;
}

export interface DeviceServiceOptions {
  /** Where the pinned device tools live (~/.openseek/device-tools). */
  readonly toolsDir: string;
  /** The hub's own state folder. */
  readonly stateDir: string;
  readonly settings: DeviceSettingsAccess;
  readonly run?: DeviceRunner;
  readonly ensureHubTool?: () => Promise<ToolPaths>;
  readonly startHub?: (hub: ToolPaths) => Promise<RunningHub>;
  readonly platforms?: () => Array<{ platform: DevicePlatform; available: boolean; reason?: string }>;
  readonly now?: () => Date;
}

interface HubDevice {
  id: string;
  name: string;
  version: string;
  platform: DevicePlatform;
  booted: boolean;
  physical: boolean;
}

type State = Record<string, unknown> & {
  hostStatus: HostStatus;
  hostStatusDetail?: string;
  hostStatuses: Record<string, { status: HostStatus; detail?: string; androidDiscoveryIncomplete?: boolean; incompletePlatforms?: DevicePlatform[] }>;
  devices: DeviceSummary[];
  sessions: DeviceSession[];
  bootingDevices: Array<DeviceSummary & { threadId: string }>;
  onboardingCompleted: boolean;
  agentAccessEnabled: boolean;
  revision: number;
  hosts: Array<Record<string, unknown>>;
};

const hostError = (reason: string, cause?: unknown) =>
  new DeviceHostUnavailableError({ hostId: LOCAL_HOST_ID as never, hostLabel: LOCAL_HOST_LABEL, reason, ...(cause === undefined ? {} : { cause }) });

const bound = (text: string) => (text.length > 2_000 ? `${text.slice(0, 1_997)}...` : text);

export function localPlatforms(): Array<{ platform: DevicePlatform; available: boolean; reason?: string }> {
  const sdk = androidSdk();
  return [
    process.platform === "darwin"
      ? hasXcrun()
        ? { platform: "ios", available: true }
        : { platform: "ios", available: false, reason: "Xcode command line tools (xcrun simctl) are not installed." }
      : { platform: "ios", available: false, reason: "iOS simulators need macOS." },
    sdk.adb
      ? { platform: "android", available: true }
      : { platform: "android", available: false, reason: "The Android SDK (platform-tools/adb) was not found. Set ANDROID_HOME." },
  ];
}

export class DeviceService {
  private hub: RunningHub | null = null;
  private starting: Promise<RunningHub> | null = null;
  private stopping = false;
  private readonly listeners = new Set<(state: unknown) => void>();
  private state: State;
  private readonly run: DeviceRunner;
  private readonly platforms: () => Array<{ platform: DevicePlatform; available: boolean; reason?: string }>;
  private cachedPlatforms: Array<{ platform: DevicePlatform; available: boolean; reason?: string }> | null = null;

  constructor(private readonly options: DeviceServiceOptions) {
    this.run = options.run ?? runDeviceCommand;
    this.platforms = options.platforms ?? localPlatforms;
    const settings = options.settings.read();
    this.state = {
      supportsHostRetry: true,
      supportsToolUpdate: true,
      supportsToolInspection: true,
      supportsEasHosts: false,
      supportsSimlockHosts: false,
      hosts: [],
      hostStatus: settings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      bootingDevices: [],
      onboardingCompleted: settings.onboardingCompleted,
      agentAccessEnabled: settings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    };
    this.state.hosts = [this.hostSummary()];
  }

  /** The running hub, for the /api/device-hub proxy. */
  endpoint(): HubEndpoint | null {
    return this.hub ? { origin: this.hub.origin, token: this.hub.token } : null;
  }

  snapshot(): unknown {
    // Optional fields go on the wire absent, never as undefined.
    const { hostStatusDetail, ...state } = this.state;
    return { ...state, ...(hostStatusDetail ? { hostStatusDetail } : {}), easHosts: [], simlockHosts: [] };
  }

  subscribe(listener: (state: unknown) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  private publish(update: (state: State) => Partial<State>): void {
    this.state = { ...this.state, ...update(this.state) };
    this.state.revision += 1;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private hostPlatforms() {
    this.cachedPlatforms ??= this.platforms();
    return this.cachedPlatforms;
  }

  private hostSummary(): Record<string, unknown> {
    const running = this.hub ? DEVICE_HUB.version : null;
    return {
      id: LOCAL_HOST_ID,
      label: LOCAL_HOST_LABEL,
      kind: "local",
      platforms: this.hostPlatforms(),
      tools: {
        hub: toolVersion(this.options.toolsDir, DEVICE_HUB, running),
        agent: toolVersion(this.options.toolsDir, AGENT_DEVICE, null),
      },
      hubInstalled: isInstalled(this.options.toolsDir, DEVICE_HUB),
      agentDeviceInstalled: isInstalled(this.options.toolsDir, AGENT_DEVICE),
    };
  }

  private setHostStatus(status: HostStatus, detail?: string, extra: { androidDiscoveryIncomplete?: boolean; incompletePlatforms?: DevicePlatform[] } = {}) {
    this.publish(() => ({
      hostStatus: status,
      hostStatusDetail: detail,
      hostStatuses: { [LOCAL_HOST_ID]: { status, ...(detail ? { detail } : {}), ...extra } },
      hosts: [this.hostSummary()],
    }));
  }

  private enabled(): boolean {
    return this.options.settings.read().enabled;
  }

  private assertHost(hostId: string | undefined) {
    if (hostId !== undefined && hostId !== LOCAL_HOST_ID) {
      throw new DeviceHostUnavailableError({ hostId: hostId as never, reason: "OpenSeek runs devices on this machine only." });
    }
  }

  /** Installs (pinned, integrity-checked) and starts the hub when needed. */
  private async readiness(): Promise<RunningHub> {
    if (!this.enabled()) throw hostError("Device support is turned off.");
    if (this.hub) return this.hub;
    this.starting ??= this.startHubOnce().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startHubOnce(): Promise<RunningHub> {
    try {
      if (!isInstalled(this.options.toolsDir, DEVICE_HUB)) this.setHostStatus("installing");
      const paths = await (this.options.ensureHubTool ?? (() => ensureTool(this.options.toolsDir, DEVICE_HUB)))();
      this.setHostStatus("starting");
      const start =
        this.options.startHub ??
        ((hub: ToolPaths) => {
          const nodePath = findNode();
          if (!nodePath) throw new Error("Node.js was not found on PATH; the device hub runs on Node.");
          return startHub({ hub, stateDir: this.options.stateDir, nodePath, cwd: this.options.stateDir });
        });
      const hub = await start(paths);
      this.hub = hub;
      this.stopping = false;
      void hub.exited.then((code) => {
        if (this.hub !== hub) return;
        this.hub = null;
        if (!this.stopping && this.enabled()) this.setHostStatus("failed", `The device hub exited (code ${code}). Retry to start it again.`);
      });
      this.setHostStatus("ready");
      return hub;
    } catch (cause) {
      const detail =
        cause instanceof ToolInstallError ? cause.message : cause instanceof Error ? cause.message : String(cause);
      this.setHostStatus("failed", bound(detail));
      if (cause instanceof ToolInstallError && cause.reason === "npm_not_found") {
        throw new DeviceOperationError({ operation: "setup", reason: "package_manager_missing", cause: detail });
      }
      throw hostError(bound(detail), detail);
    }
  }

  private async hubFetch(hub: RunningHub, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
    const { timeoutMs = 15_000, ...rest } = init;
    return fetch(`${hub.origin}${path}`, {
      ...rest,
      headers: { authorization: `Bearer ${hub.token}`, ...(rest.body ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async hubPost(hub: RunningHub, path: string, body: Record<string, string>, operation: string, timeoutMs = BOOT_TIMEOUT_MS) {
    let response: Response;
    try {
      response = await this.hubFetch(hub, path, { method: "POST", body: JSON.stringify(body), timeoutMs });
    } catch (cause) {
      throw new DeviceOperationError({ operation, reason: "request_failed", cause: String(cause) });
    }
    const result = (await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))) as {
      ok?: boolean;
      id?: string;
      serial?: string;
      error?: string;
      errors?: Array<{ message: string; error?: string }>;
    };
    return result;
  }

  /** Lists devices: the hub's simulators and emulators, plus AVDs it did not list. */
  private async refresh(hub: RunningHub): Promise<State> {
    let listed: { simulators: HubDevice[]; emulators: HubDevice[]; errors?: Array<{ message: string; error?: string }> };
    try {
      const response = await this.hubFetch(hub, "/api/devices", { timeoutMs: LIST_TIMEOUT_MS });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      listed = (await response.json()) as typeof listed;
    } catch (cause) {
      const detail = cause instanceof Error && cause.name === "TimeoutError" ? `The device hub did not answer within ${LIST_TIMEOUT_MS / 1000} seconds.` : `Could not list devices: ${String(cause)}`;
      this.setHostStatus("ready", detail, {
        incompletePlatforms: this.hostPlatforms().filter((entry) => entry.available).map((entry) => entry.platform),
      });
      return this.state;
    }
    const androidAvailable = this.hostPlatforms().some((entry) => entry.platform === "android" && entry.available);
    const devices: HubDevice[] = [...(listed.simulators ?? []), ...(listed.emulators ?? [])];
    const details = (listed.errors ?? [])
      .filter((error) => !(!androidAvailable && error.message.startsWith("[android-utils] ")))
      .filter((error) => !(error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") && /ENOENT/.test(error.error ?? "")))
      .map((error) => bound(error.message));
    let androidDiscoveryIncomplete = false;
    if (androidAvailable) {
      if ((listed.errors ?? []).some((error) => error.message.startsWith(AVDMANAGER_LIST_FAILED))) {
        devices.push(...(await this.adbDevices()));
      }
      const avds = await this.run("emulator", ["-list-avds"]);
      if (avds.code !== 0) {
        androidDiscoveryIncomplete = true;
        details.push(`Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`);
      }
      for (const name of (avds.code === 0 ? avds.stdout : "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
        if (!devices.some((device) => device.platform === "android" && device.name === name)) {
          devices.push({ id: name, name, platform: "android", version: "Android", booted: false, physical: false });
        }
      }
    }
    const summaries: DeviceSummary[] = devices
      .filter((device) => device.id && device.name)
      .map((device) => ({
        hostId: LOCAL_HOST_ID as never,
        id: device.id as never,
        platform: device.platform,
        name: device.name as never,
        version: device.version ?? "",
        booted: Boolean(device.booted),
        physical: Boolean(device.physical),
      }));
    this.publish(() => ({ devices: summaries }));
    this.setHostStatus("ready", details.join("\n") || undefined, androidDiscoveryIncomplete ? { androidDiscoveryIncomplete } : {});
    return this.state;
  }

  private async adbDevices(): Promise<HubDevice[]> {
    const listed = await this.run("adb", ["devices", "-l"]);
    if (listed.code !== 0) return [];
    const serials = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap(([serial, state]) => (serial && state === "device" ? [serial] : []));
    const found: HubDevice[] = [];
    for (const serial of serials) {
      const props = new Map(
        (await this.run("adb", ["-s", serial, "shell", "getprop"])).stdout.split(/\r?\n/).flatMap((line) => {
          const match = /^\[([^\]]+)\]: \[(.*)\]$/.exec(line.trim());
          return match ? [[match[1]!, match[2]!] as const] : [];
        }),
      );
      const emulator = props.get("ro.kernel.qemu") === "1" || props.get("ro.boot.qemu") === "1";
      const avdName = emulator
        ? (await this.run("adb", ["-s", serial, "emu", "avd", "name"])).stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line && line !== "OK" && !line.startsWith("KO"))
        : undefined;
      const model = props.get("ro.product.model");
      const release = props.get("ro.build.version.release");
      found.push({
        id: serial,
        name: emulator ? (avdName ?? serial) : model ? [props.get("ro.product.manufacturer"), model].filter(Boolean).join(" ") : serial,
        platform: "android",
        version: release ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}` : "Android",
        booted: true,
        physical: !emulator,
      });
    }
    return found;
  }

  async list(input: { updateTool?: "hub" | "agent"; inspectOnly?: boolean; retryHostId?: string } = {}): Promise<unknown> {
    if (input.inspectOnly || input.updateTool) {
      // Versions are pinned to upstream's; an update installs the pinned version when it is missing.
      if (input.updateTool === "agent") await ensureTool(this.options.toolsDir, AGENT_DEVICE).catch(() => undefined);
      if (input.updateTool === "hub" && !isInstalled(this.options.toolsDir, DEVICE_HUB)) await this.readiness().catch(() => undefined);
      this.cachedPlatforms = null;
      this.publish(() => ({ hosts: [this.hostSummary()] }));
      return this.snapshot();
    }
    if (!this.enabled()) return this.snapshot();
    if (input.retryHostId !== undefined) {
      this.assertHost(input.retryHostId);
      this.cachedPlatforms = null;
      if (this.state.hostStatus === "failed") this.stopHub();
    }
    try {
      await this.refresh(await this.readiness());
    } catch {
      // The failure is in hostStatus and its detail.
    }
    return this.snapshot();
  }

  async configure(input: { enabled?: boolean; agentAccessEnabled?: boolean; onboardingCompleted?: boolean }): Promise<unknown> {
    const current = this.options.settings.read();
    const enabled = input.enabled ?? current.enabled;
    try {
      this.options.settings.write({
        ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
        ...(input.agentAccessEnabled === undefined ? {} : { enableAgentDeviceAccess: input.agentAccessEnabled }),
        ...(input.onboardingCompleted === undefined ? {} : { deviceOnboardingCompleted: input.onboardingCompleted }),
      });
    } catch (cause) {
      throw new DeviceOperationError({ operation: "configure", reason: "settings_failed", cause: String(cause) });
    }
    if (!enabled) this.stopHub();
    this.publish((state) => ({
      hostStatus: enabled ? (this.hub ? "ready" : "idle") : "disabled",
      hostStatusDetail: undefined,
      hostStatuses: {},
      devices: enabled ? state.devices : [],
      sessions: enabled ? state.sessions : [],
      bootingDevices: enabled ? state.bootingDevices : [],
      agentAccessEnabled: input.agentAccessEnabled ?? current.agentAccessEnabled,
      onboardingCompleted: input.onboardingCompleted ?? state.onboardingCompleted,
    }));
    return this.list();
  }

  private find(deviceId: string, platform?: DevicePlatform): DeviceSummary | undefined {
    const exact = this.state.devices.find((device) => device.id === deviceId);
    if (exact || platform !== "android") return exact;
    const byAvd = this.state.devices.filter((device) => device.platform === "android" && !device.physical && device.booted && device.name === deviceId);
    return byAvd.length === 1 ? byAvd[0] : undefined;
  }

  private ensurePlatform(platform: DevicePlatform) {
    const availability = this.hostPlatforms().find((entry) => entry.platform === platform);
    if (!availability?.available) {
      throw new DevicePlatformUnavailableError({ hostId: LOCAL_HOST_ID as never, platform, reason: availability?.reason ?? "Platform toolchain missing." });
    }
  }

  async open(input: { threadId: string; hostId?: string; deviceId: string; platform: DevicePlatform; boot?: boolean }): Promise<DeviceSession> {
    this.assertHost(input.hostId);
    this.ensurePlatform(input.platform);
    const hub = await this.readiness();
    await this.refresh(hub);
    let device = this.find(input.deviceId, input.platform);
    if (!device) throw new DeviceNotFoundError({ hostId: LOCAL_HOST_ID as never, deviceId: input.deviceId as never });
    if (!device.booted && input.boot !== false) {
      const booting = { ...device, threadId: input.threadId };
      this.publish((state) => ({ bootingDevices: [...state.bootingDevices.filter((entry) => entry.id !== booting.id), booting] }));
      let bootedId: string;
      try {
        bootedId = await this.boot(hub, device);
      } finally {
        this.publish((state) => ({ bootingDevices: state.bootingDevices.filter((entry) => entry.id !== booting.id) }));
      }
      await this.refresh(hub);
      device = this.find(bootedId) ?? this.find(device.id);
      if (!device) throw new DeviceNotFoundError({ hostId: LOCAL_HOST_ID as never, deviceId: bootedId as never });
    } else if (device.booted && device.platform === "ios") {
      await this.attachIos(hub, device.id, "open");
    }
    if (!this.enabled()) throw hostError("Device support was turned off while the device was opening.");
    const session: DeviceSession = {
      threadId: input.threadId as never,
      hostId: LOCAL_HOST_ID as never,
      deviceId: device.id,
      platform: device.platform,
      openedAt: (this.options.now?.() ?? new Date()).toISOString(),
    };
    this.publish((state) => ({
      sessions: [...state.sessions.filter((existing) => !(existing.threadId === session.threadId && existing.deviceId === session.deviceId)), session],
    }));
    return session;
  }

  // Booting alone attaches no serve-sim helper; the grid start does both, and is idempotent.
  private async attachIos(hub: RunningHub, udid: string, operation: string) {
    const result = await this.hubPost(hub, "/vendor/serve-sim/grid/api/start", { udid }, operation);
    if (!result.ok) throw new DeviceOperationError({ operation, reason: "hub_rejected", cause: result.error ?? "attach failed" });
  }

  private async boot(hub: RunningHub, device: DeviceSummary): Promise<string> {
    const result = await this.hubPost(hub, "/api/devices/boot", { platform: device.platform, id: device.id, name: device.name }, "boot");
    if (!result.ok) {
      const diagnostics = [result.error, ...(result.errors ?? []).flatMap((error) => [error.message, error.error])]
        .filter((entry): entry is string => Boolean(entry?.trim()))
        .join("\n\n");
      throw new DeviceBootError({
        hostId: LOCAL_HOST_ID as never,
        deviceId: device.id,
        reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(diagnostics)
          ? "disk_space"
          : /timed? out|timeout/i.test(diagnostics)
            ? "timeout"
            : "launch_failed",
        ...(diagnostics ? { diagnostics: bound(diagnostics) } : {}),
        cause: result,
      });
    }
    const bootedId = result.serial ?? result.id ?? device.id;
    if (device.platform === "ios") await this.attachIos(hub, device.id, "boot");
    else if (!device.physical && EMULATOR_SERIAL.test(bootedId)) await this.waitForAndroid(hub, bootedId);
    return bootedId;
  }

  private async waitForAndroid(hub: RunningHub, serial: string) {
    const bootDeadline = Date.now() + ANDROID_BOOT_COMPLETED_TIMEOUT_MS;
    while (Date.now() < bootDeadline) {
      const probe = await this.run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], { timeoutMs: 10_000 });
      if (probe.code === 0 && probe.stdout.trim() === "1") break;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    // Warm serve-emu up so the panel's first frame does not time out.
    const warmDeadline = Date.now() + ANDROID_WARMUP_TIMEOUT_MS;
    while (Date.now() < warmDeadline) {
      const response = await this.hubFetch(hub, `/vendor/serve-emu/health?device=${encodeURIComponent(serial)}`, { timeoutMs: 10_000 }).catch(() => null);
      if (response && response.status !== 503) return;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  async close(input: { hostId?: string; threadId: string; deviceId?: string; shutdown?: boolean }): Promise<void> {
    const closing = this.state.sessions.filter(
      (session) => session.threadId === input.threadId && (input.deviceId === undefined || session.deviceId === input.deviceId),
    );
    if (input.shutdown) {
      for (const device of new Map(closing.map((session) => [session.deviceId, session.platform]))) {
        await this.shutdown({ deviceId: device[0], platform: device[1] });
      }
    }
    this.publish((state) => ({
      sessions: state.sessions.filter(
        (session) =>
          !closing.includes(session) && !(input.shutdown && closing.some((closed) => closed.deviceId === session.deviceId)),
      ),
    }));
  }

  async shutdown(input: { hostId?: string; deviceId: string; platform: DevicePlatform }): Promise<void> {
    this.assertHost(input.hostId);
    this.publish((state) => ({ sessions: state.sessions.filter((session) => session.deviceId !== input.deviceId) }));
    const hub = await this.readiness();
    const result =
      input.platform === "ios"
        ? await this.hubPost(hub, "/vendor/serve-sim/grid/api/shutdown", { udid: input.deviceId }, "shutdown")
        : await this.hubPost(hub, "/api/devices/shutdown", { platform: input.platform, id: input.deviceId }, "shutdown", 45_000);
    if (!result.ok) {
      // serve-sim runs simctl bare, so a simulator that is already off fails there.
      const state = await this.refresh(hub);
      if (state.devices.find((device) => device.id === input.deviceId)?.booted !== false) {
        throw new DeviceOperationError({ operation: "shutdown", reason: "hub_rejected", cause: result.error ?? "shutdown failed" });
      }
    }
    this.publish((state) => ({ devices: state.devices.map((device) => (device.id === input.deviceId ? { ...device, booted: false } : device)) }));
    await this.refresh(hub).catch(() => undefined);
  }

  private async resolve(deviceId: string): Promise<{ hub: RunningHub; device: DeviceSummary }> {
    const hub = await this.readiness();
    const device = this.find(deviceId) ?? (await this.refresh(hub), this.find(deviceId));
    if (!device) throw new DeviceNotFoundError({ hostId: LOCAL_HOST_ID as never, deviceId: deviceId as never });
    return { hub, device };
  }

  private actionHost(hub: RunningHub): ActionHost {
    return { run: this.run, nodePath: hub.nodePath, helpers: hub.helpers };
  }

  async detail(input: { hostId?: string; deviceId: string }): Promise<DeviceDetail> {
    this.assertHost(input.hostId);
    const { hub, device } = await this.resolve(input.deviceId);
    const read = await readDeviceDetail(this.actionHost(hub), device.platform, device.id);
    return { hostId: LOCAL_HOST_ID as never, deviceId: device.id, ...read, readAt: (this.options.now?.() ?? new Date()).toISOString() };
  }

  async action(input: DeviceActionInput): Promise<DeviceDetail> {
    this.assertHost(input.hostId);
    const { hub, device } = await this.resolve(input.deviceId);
    await runDeviceAction(this.actionHost(hub), device.platform, input);
    return this.detail({ deviceId: device.id });
  }

  /** A PNG of the device's screen; Xcode 26 runtimes fall back to simctl when the hub cannot. */
  async screenshot(deviceId: string): Promise<Uint8Array> {
    const { hub, device } = await this.resolve(deviceId);
    const vendor = device.platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";
    const response = await this.hubFetch(hub, `${vendor}/api/screenshot?device=${encodeURIComponent(device.id)}`, {
      method: "POST",
      timeoutMs: SCREENSHOT_TIMEOUT_MS,
    }).catch(() => null);
    if (response?.ok) return new Uint8Array(await response.arrayBuffer());
    if (device.platform === "ios") {
      const dir = join(this.options.stateDir, "screenshots");
      const file = join(dir, `${device.id}-${Date.now()}.png`);
      const { mkdirSync, readFileSync, rmSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true });
      const capture = await this.run("xcrun", ["simctl", "io", device.id, "screenshot", "--type=png", file], { timeoutMs: SCREENSHOT_TIMEOUT_MS });
      if (capture.code === 0) {
        const png = readFileSync(file);
        rmSync(file, { force: true });
        return new Uint8Array(png);
      }
    }
    throw new DeviceOperationError({ operation: "screenshot", reason: response ? "hub_rejected" : "request_failed", cause: `HTTP ${response?.status ?? "none"}` });
  }

  private stopHub() {
    if (!this.hub) return;
    this.stopping = true;
    this.hub.stop();
    this.hub = null;
  }

  /** Stops the hub this server started (the hub stops the stream helpers it spawned). */
  stop() {
    this.stopHub();
  }
}
