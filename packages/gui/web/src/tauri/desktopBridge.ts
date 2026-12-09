// Tauri stand-in for the contracts' `DesktopBridge`, which upstream injects as
// `window.desktopBridge` from an Electron preload. The Tauri shell has no preload
// script, so this module mounts the same global at load time (imported first from
// main.tsx) whenever the webview exposes Tauri's internal IPC.
//
// F05 scope: window controls, openExternal, clipboard and platform information are real.
// F06 adds the folder/file pickers, native system notifications (see ./notifications) and
// routes openExternal through the shell's `gui_open_url` command, which the webview can
// call without plugin permissions; the shell plugin's own open command is ACL-blocked.
// Client settings and the context menu delegate to the web implementations, which work in
// any webview, until native versions land. Every other member fails the way the RPC server
// fails an unserved method — an `EnvironmentAuthorizationError` carrying the
// `openseek.unsupported` permission — and is marked false in `DESKTOP_BRIDGE_CAPABILITIES`
// so the UI can hide it. Subscription members stay silent instead of throwing, mirroring
// the server's never-ending empty stream for unserved subscriptions; synchronous getters
// answer with the web build's neutral values, and optional or nested members stay absent so
// upstream `?.` guards apply, because callers reach several of them at module load without
// a try/catch.

import {
  type AdvertisedEndpoint,
  AuthOrchestrationReadScope,
  type DesktopBridge,
  type DesktopServerExposureMode,
  type DesktopServerExposureState,
  type DesktopEnvironmentBootstrap,
  EnvironmentAuthorizationError,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@openseek-gui/contracts";
import { PROJECT_FAVICON_EXTENSIONS } from "@openseek-gui/shared/projectFavicon";
import { listen as tauriListen } from "@tauri-apps/api/event";

import { readBrowserClientSettings, writeBrowserClientSettings } from "../clientPersistenceStorage";
import { showContextMenuFallback } from "../contextMenuFallback";
import { openUrl, pickDirectory, pickFiles } from "./native";
import { installNativeNotifications } from "./notifications";

/** Mirrors gui-server's `UNSUPPORTED_PERMISSION`; the UI hides features whose methods carry it. */
export const UNSUPPORTED_PERMISSION = "openseek.unsupported";

export function unsupportedBridgeError(member: string): EnvironmentAuthorizationError {
  return new EnvironmentAuthorizationError({
    message: `${member} is not available in OpenSeek yet.`,
    requiredScope: AuthOrchestrationReadScope,
    requiredPermission: UNSUPPORTED_PERMISSION,
  });
}

/** The slice of `window.__TAURI_INTERNALS__` this bridge uses. */
export interface TauriInternals {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** What the bridge reads from its host besides internals; `window` satisfies it. */
export interface TauriHost {
  readonly navigator?: {
    readonly language?: string;
    readonly languages?: readonly string[];
    readonly userAgent?: string;
    readonly userAgentData?: { readonly platform?: string };
  };
  /**
   * Where the shell's server sidecar listens, injected by the Tauri initialization script
   * before any page script runs (packages/gui-app/src-tauri/src/lib.rs).
   */
  readonly __OPENSEEK_LOCAL_ENVIRONMENT__?: {
    readonly httpBaseUrl?: unknown;
    readonly wsBaseUrl?: unknown;
  };
}

/** The primary local environment the shell started, or none outside the desktop shell. */
export function localEnvironmentBootstraps(host: TauriHost): DesktopEnvironmentBootstrap[] {
  const injected = host.__OPENSEEK_LOCAL_ENVIRONMENT__;
  const httpBaseUrl = typeof injected?.httpBaseUrl === "string" ? injected.httpBaseUrl : null;
  const wsBaseUrl = typeof injected?.wsBaseUrl === "string" ? injected.wsBaseUrl : null;
  if (httpBaseUrl === null || wsBaseUrl === null) return [];
  return [{ id: PRIMARY_LOCAL_ENVIRONMENT_ID, label: "Local environment", httpBaseUrl, wsBaseUrl }];
}

export function isTauriEnvironment(host: unknown): boolean {
  if (host === null || typeof host !== "object") return false;
  const internals = (host as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  return (
    typeof internals === "object" &&
    internals !== null &&
    typeof (internals as { invoke?: unknown }).invoke === "function"
  );
}

/** Node's `process.platform` values, which the Electron bridge reported. */
export function detectClientPlatform(host: TauriHost): string {
  const data = host.navigator?.userAgentData?.platform?.toLowerCase() ?? "";
  if (data.includes("mac")) return "darwin";
  if (data.includes("win")) return "win32";
  if (data.length > 0) return "linux";
  const userAgent = host.navigator?.userAgent?.toLowerCase() ?? "";
  if (userAgent.includes("mac")) return "darwin";
  if (userAgent.includes("win")) return "win32";
  return "linux";
}

const DESKTOP_BRIDGE_MEMBERS = [
  "getAppBranding",
  "getDatabaseMigrationProgress",
  "getRelayTelemetryEnabled",
  "getPathForFile",
  "getClientPlatform",
  "restartAudioService",
  "setNotificationBadge",
  "onNotificationBadgeClear",
  "onTrackpadScrollBegin",
  "onTrackpadScrollEnd",
  "revealWindow",
  "getSystemLocale",
  "getPreferredSystemLanguages",
  "getPrimaryPasteEnabled",
  "getLocalEnvironmentBootstraps",
  "getLocalEnvironmentEnabled",
  "setLocalEnvironmentEnabled",
  "getHostEnvironmentId",
  "getLocalEnvironmentBearerToken",
  "getClientSettings",
  "setClientSettings",
  "getConnectionCatalog",
  "setConnectionCatalog",
  "discoverSshHosts",
  "resolveSshHost",
  "requestSnapShotPermissions",
  "getSnapShotState",
  "setupSnapShot",
  "previewSnapShotConfig",
  "applySnapShotConfig",
  "checkSnapShotShortcut",
  "setSnapShotShortcutSuppressed",
  "listPendingSnapShots",
  "readSnapShot",
  "setSnapShotAnimationDestination",
  "dismissSnapShotAnimation",
  "acknowledgeSnapShot",
  "ensureSshEnvironment",
  "releaseSshTunnelClaim",
  "disconnectSshEnvironment",
  "fetchSshEnvironmentDescriptor",
  "bootstrapSshBearerSession",
  "fetchSshSessionState",
  "onSshPasswordPrompt",
  "onSshPasswordPromptSettled",
  "resolveSshPasswordPrompt",
  "getServerExposureState",
  "setServerExposureMode",
  "setTailscaleServeEnabled",
  "getAdvertisedEndpoints",
  "getWslState",
  "setWslBackendEnabled",
  "setWslDistro",
  "setWslOnly",
  "pickFolder",
  "toLocalBackendPath",
  "pickProjectFavicon",
  "pickThemeFiles",
  "setTheme",
  "showContextMenu",
  "receiveProviderAuthCallback",
  "cancelProviderAuthCallback",
  "startFileDrag",
  "openExternal",
  "readMedia",
  "writeClipboardPng",
  "openSystemSettings",
  "checkSystemPermission",
  "probeRemoteEditors",
  "pasteAsText",
  "onMenuAction",
  "onSnapShotEvent",
  "onQuitShortcut",
  "getWindowFullscreenState",
  "onWindowFullscreenStateChange",
  "getWindowZoomFactor",
  "getUpdateState",
  "setUpdateChannel",
  "checkForUpdate",
  "downloadUpdate",
  "installUpdate",
  "onUpdateState",
  "cliCommand",
  "webLinks",
  "appActivation",
  "preview",
  "appleSpeech",
] as const satisfies ReadonlyArray<keyof DesktopBridge>;

export type DesktopBridgeMember = (typeof DESKTOP_BRIDGE_MEMBERS)[number];

const DESKTOP_BRIDGE_MEMBER_SET: ReadonlySet<string> = new Set<string>(DESKTOP_BRIDGE_MEMBERS);

const IMPLEMENTED_MEMBERS = [
  "getClientPlatform",
  "onMenuAction",
  "getLocalEnvironmentBootstraps",
  "getSystemLocale",
  "getPreferredSystemLanguages",
  "revealWindow",
  "getWindowFullscreenState",
  "onWindowFullscreenStateChange",
  "openExternal",
  "writeClipboardPng",
  "pasteAsText",
  "getClientSettings",
  "setClientSettings",
  "showContextMenu",
  "pickFolder",
  "pickProjectFavicon",
  "pickThemeFiles",
  "getServerExposureState",
  "setServerExposureMode",
  "getAdvertisedEndpoints",
] as const satisfies ReadonlyArray<keyof DesktopBridge>;

const IMPLEMENTED_MEMBER_SET: ReadonlySet<string> = new Set<string>(IMPLEMENTED_MEMBERS);

/** Per-member support flags; F06/F07 flip entries as they port the remaining members. */
export const DESKTOP_BRIDGE_CAPABILITIES: Readonly<Record<DesktopBridgeMember, boolean>> =
  Object.freeze(
    Object.fromEntries(
      DESKTOP_BRIDGE_MEMBERS.map((member) => [member, IMPLEMENTED_MEMBER_SET.has(member)]),
    ) as Readonly<Record<DesktopBridgeMember, boolean>>,
  );

/** Members that register a listener and hand back an unsubscribe; upstream streams stay silent. */
const SUBSCRIPTION_MEMBERS: ReadonlySet<string> = new Set([
  "onNotificationBadgeClear",
  "onTrackpadScrollBegin",
  "onTrackpadScrollEnd",
  "onSshPasswordPrompt",
  "onSshPasswordPromptSettled",
  "onSnapShotEvent",
  "onQuitShortcut",
  "onUpdateState",
]);

/**
 * Synchronous getters upstream calls at module load or inside event handlers without a
 * try/catch (branding.ts, publicConfig.ts, the terminal paste guard, …). They answer with
 * the neutral value the web build falls back to instead of throwing; the capability table
 * still marks them false.
 */
const NEUTRAL_SYNC_VALUES: Partial<DesktopBridge> = {
  getAppBranding: () => null,
  getRelayTelemetryEnabled: () => null,
  // An empty string reads as "no local path" in resolveLocalFilePath.
  getPathForFile: () => "",
  // `true` keeps isLocalEnvironmentDisabled() false, matching the web build.
  getLocalEnvironmentEnabled: () => true,
  getWindowZoomFactor: () => 1,
};

/**
 * Async members that resolve to a neutral value instead of rejecting. A rejecting
 * `getLocalEnvironmentBearerToken` would turn every primary HTTP request into a
 * TransportError once the bridge is mounted (httpLayer skips its same-origin path
 * whenever `window.desktopBridge` exists); resolving null matches the bridge-less web
 * build, where desktopAuth resolves null and requests simply go out without an auth
 * header. F06 replaces this with the real Tauri credential command.
 */
const NEUTRAL_ASYNC_VALUES: Partial<Record<keyof DesktopBridge, () => Promise<unknown>>> = {
  getLocalEnvironmentBearerToken: () => Promise.resolve(null),
  // No WSL outside Windows: Settings hides its row instead of showing a load error.
  getWslState: () =>
    Promise.resolve({
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }),
};

/**
 * Members that stay absent (undefined) so upstream `?.` / `?.()` guards apply: the optional
 * interface members, the nested preview bridge (callers gate on `desktopBridge?.preview`),
 * and appleSpeech.
 */
const ABSENT_MEMBERS: ReadonlySet<string> = new Set([
  "appleSpeech",
  "preview",
  "getDatabaseMigrationProgress",
  "restartAudioService",
  "getPrimaryPasteEnabled",
  "getHostEnvironmentId",
]);

const FULLSCREEN_POLL_INTERVAL_MS = 1_000;

function unsupportedMember(member: string) {
  if (SUBSCRIPTION_MEMBERS.has(member)) {
    return () => () => {};
  }
  return async () => {
    throw unsupportedBridgeError(member);
  };
}

function unsupportedGroup(group: string) {
  const handlers = new Map<string, unknown>();
  return new Proxy(
    {},
    {
      get(_target: object, property: string | symbol) {
        if (typeof property !== "string") return undefined;
        let handler = handlers.get(property);
        if (handler === undefined) {
          handler = property.startsWith("on")
            ? () => () => {}
            : async () => {
                throw unsupportedBridgeError(`${group}.${property}`);
              };
          handlers.set(property, handler);
        }
        return handler;
      },
    },
  );
}

function withUnsupportedFallbacks(implemented: Partial<DesktopBridge>): DesktopBridge {
  const fallbacks = new Map<string, unknown>();
  const base = implemented as DesktopBridge;
  return new Proxy(base, {
    get(target: DesktopBridge, property: string | symbol, receiver: object) {
      if (typeof property !== "string" || !DESKTOP_BRIDGE_MEMBER_SET.has(property)) {
        return Reflect.get(target, property, receiver);
      }
      if (IMPLEMENTED_MEMBER_SET.has(property)) {
        return Reflect.get(target, property, receiver);
      }
      if (!fallbacks.has(property)) {
        const member = property as keyof DesktopBridge;
        const neutral = NEUTRAL_SYNC_VALUES[member] ?? NEUTRAL_ASYNC_VALUES[member];
        fallbacks.set(
          property,
          ABSENT_MEMBERS.has(property)
            ? undefined
            : neutral !== undefined
              ? neutral
              : property === "cliCommand" || property === "webLinks" || property === "appActivation"
                ? unsupportedGroup(property)
                : unsupportedMember(property),
        );
      }
      return fallbacks.get(property);
    },
  });
}

/** The sidecar's network access route (gui-server auth/http.ts); `mode` switches it. */
async function networkAccess(
  host: TauriHost,
  mode?: DesktopServerExposureMode,
): Promise<{ state: DesktopServerExposureState; endpoints: AdvertisedEndpoint[] }> {
  const [bootstrap] = localEnvironmentBootstraps(host);
  if (bootstrap?.httpBaseUrl == null) throw new Error("The local environment is not running.");
  const url = new URL("/api/openseek/network-access", bootstrap.httpBaseUrl);
  // Turning network access on moves the listener; a read right after may land in the gap.
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(
        url,
        mode === undefined
          ? {}
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) },
      );
      if (!response.ok) throw new Error(`Network access: ${response.status} ${await response.text()}`);
      return (await response.json()) as { state: DesktopServerExposureState; endpoints: AdvertisedEndpoint[] };
    } catch (cause) {
      if (mode !== undefined || attempt >= 10) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** Subscribes to a Tauri event; resolves the unsubscribe. `@tauri-apps/api/event`'s listen fits. */
export type TauriListen = (
  event: string,
  handler: (event: { readonly payload: unknown }) => void,
) => Promise<() => void>;

/** The event the shell's native menu emits (packages/gui-app/src-tauri/src/menu.rs). */
export const MENU_ACTION_EVENT = "openseek-menu-action";

/** A sync unsubscribe over an async Tauri listen, safe to call before the listen settles. */
export function subscribeTauriEvent(
  listenEvent: TauriListen,
  event: string,
  handler: (payload: unknown) => void,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listenEvent(event, (e) => {
    if (!disposed) handler(e.payload);
  })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function createDesktopBridge(
  internals: TauriInternals,
  host: TauriHost = {},
  listenEvent: TauriListen = tauriListen as TauriListen,
): DesktopBridge {
  let fullscreen = false;
  const fullscreenListeners = new Set<(fullscreen: boolean) => void>();
  let fullscreenTimer: ReturnType<typeof setInterval> | undefined;

  const refreshFullscreenState = async () => {
    try {
      const fullscreenNow = (await internals.invoke("plugin:window|is_fullscreen")) === true;
      if (fullscreenNow === fullscreen) return;
      fullscreen = fullscreenNow;
      for (const listener of [...fullscreenListeners]) listener(fullscreenNow);
    } catch {
      // The window may be closing; the next poll retries.
    }
  };

  const implemented: Partial<DesktopBridge> = {
    getServerExposureState: async () => (await networkAccess(host)).state,
    setServerExposureMode: async (mode) => (await networkAccess(host, mode)).state,
    getAdvertisedEndpoints: async () => (await networkAccess(host)).endpoints,
    getClientPlatform: () => detectClientPlatform(host),
    getLocalEnvironmentBootstraps: () => localEnvironmentBootstraps(host),
    onMenuAction: (listener) =>
      subscribeTauriEvent(listenEvent, MENU_ACTION_EVENT, (payload) => {
        if (typeof payload === "string") listener(payload);
      }),
    getSystemLocale: () => host.navigator?.language || null,
    getPreferredSystemLanguages: () => {
      const languages = host.navigator?.languages ?? [];
      if (languages.length > 0) return [...languages];
      const language = host.navigator?.language;
      return language === undefined || language === "" ? [] : [language];
    },
    revealWindow: async () => {
      await internals.invoke("plugin:window|unminimize");
      await internals.invoke("plugin:window|set_focus");
    },
    getWindowFullscreenState: () => fullscreen,
    onWindowFullscreenStateChange: (listener) => {
      fullscreenListeners.add(listener);
      // Tauri core emits no fullscreen event; poll while anyone is listening.
      fullscreenTimer ??= setInterval(
        () => void refreshFullscreenState(),
        FULLSCREEN_POLL_INTERVAL_MS,
      );
      void refreshFullscreenState();
      return () => {
        fullscreenListeners.delete(listener);
        if (fullscreenListeners.size === 0 && fullscreenTimer !== undefined) {
          clearInterval(fullscreenTimer);
          fullscreenTimer = undefined;
        }
      };
    },
    openExternal: async (url) => {
      try {
        return await openUrl(url);
      } catch {
        return false;
      }
    },
    pickFolder: async (options) => await pickDirectory(options?.initialPath),
    pickProjectFavicon: async (initialPath) => {
      const picked = await pickFiles({
        initialPath: initialPath ?? null,
        extensions: PROJECT_FAVICON_EXTENSIONS.map((extension) => extension.slice(1)),
        multiple: false,
        includeText: false,
      });
      return picked?.[0]?.path ?? null;
    },
    pickThemeFiles: async () => {
      const picked = await pickFiles({ extensions: ["json"], multiple: true, includeText: true });
      if (picked === null) return null;
      return picked.map((file) => ({ name: file.name, size: file.size, text: file.text }));
    },
    writeClipboardPng: async (png) => {
      const clipboard = globalThis.navigator?.clipboard;
      if (clipboard === undefined || typeof ClipboardItem === "undefined") {
        throw new Error("The desktop clipboard is unavailable in this webview.");
      }
      const bytes = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength);
      await clipboard.write([
        new ClipboardItem({ "image/png": new Blob([bytes as ArrayBuffer], { type: "image/png" }) }),
      ]);
    },
    pasteAsText: async () => {
      const text = await globalThis.navigator?.clipboard?.readText();
      if (text === undefined) return;
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/plain", text);
      const target = globalThis.document?.activeElement ?? globalThis.document?.body;
      target?.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: dataTransfer,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    },
    // localApi routes these to the bridge whenever it exists, with no fallback, so they
    // delegate to the web implementations (localStorage + DOM), which work in any webview.
    getClientSettings: async () => readBrowserClientSettings(),
    setClientSettings: async (settings) => {
      writeBrowserClientSettings(settings);
    },
    showContextMenu: showContextMenuFallback,
  };

  return withUnsupportedFallbacks(implemented);
}

/**
 * Startup milestones for scripts/gui-perf.ts (the shell prints them on stderr): `ui-ready` once
 * the sidebar is drawn and takes clicks, `composer-ready` once a composer takes input.
 */
export function reportPerfMarks(internals: TauriInternals, doc: Document | undefined = globalThis.document): void {
  if (!doc || typeof MutationObserver === "undefined") return;
  const pending = new Map<string, string>([
    // The sidebar, or the welcome page on a first run.
    ["ui-ready", '[data-slot="sidebar"] button, #root button'],
    ["composer-ready", '[contenteditable="true"], textarea'],
  ]);
  const check = () => {
    for (const [name, selector] of pending) {
      if (!doc.querySelector(selector)) continue;
      pending.delete(name);
      void internals.invoke("gui_perf_mark", { name }).catch(() => undefined);
    }
    if (pending.size === 0) observer.disconnect();
  };
  const observer = new MutationObserver(check);
  observer.observe(doc, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 60_000);
}

/** Mounts `window.desktopBridge` when running inside a Tauri webview; a no-op otherwise. */
export function installDesktopBridge(host: unknown = globalThis): DesktopBridge | undefined {
  if (!isTauriEnvironment(host)) return undefined;
  installNativeNotifications(host);
  reportPerfMarks((host as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__);
  const win = host as { desktopBridge?: DesktopBridge };
  win.desktopBridge ??= createDesktopBridge(
    (host as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__,
    host as TauriHost,
  );
  return win.desktopBridge;
}

// Upstream's preload installs the bridge before any web module runs, and env.ts reads
// `window.desktopBridge` at module load; main.tsx imports this module first to keep that
// detection reliable under Tauri.
installDesktopBridge();
