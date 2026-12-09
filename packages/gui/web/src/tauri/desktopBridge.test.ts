import { DEFAULT_CLIENT_SETTINGS, EnvironmentAuthorizationError } from "@openseek-gui/contracts";
import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vite-plus/test";

import { readBrowserClientSettings } from "../clientPersistenceStorage";
import { showContextMenuFallback } from "../contextMenuFallback";
import {
  createDesktopBridge,
  DESKTOP_BRIDGE_CAPABILITIES,
  detectClientPlatform,
  installDesktopBridge,
  isTauriEnvironment,
  UNSUPPORTED_PERMISSION,
} from "./desktopBridge";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

const invokeMock = vi.mocked(invoke);

function fakeInternals() {
  return { invoke: vi.fn(async () => undefined) };
}

function recordingInternals() {
  return {
    invoke: vi.fn(
      async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => undefined,
    ),
  };
}

describe("isTauriEnvironment", () => {
  it("is false without Tauri internals", () => {
    expect(isTauriEnvironment({})).toBe(false);
    expect(isTauriEnvironment(null)).toBe(false);
    expect(isTauriEnvironment(undefined)).toBe(false);
    expect(isTauriEnvironment({ __TAURI_INTERNALS__: {} })).toBe(false);
    expect(isTauriEnvironment({ __TAURI_INTERNALS__: { invoke: "no" } })).toBe(false);
  });

  it("is true when the webview exposes Tauri internals", () => {
    expect(isTauriEnvironment({ __TAURI_INTERNALS__: { invoke: async () => undefined } })).toBe(
      true,
    );
  });
});

describe("installDesktopBridge", () => {
  it("does not mount outside a Tauri webview", () => {
    const host = { navigator: { language: "en-US" } };
    expect(installDesktopBridge(host)).toBeUndefined();
    expect((host as { desktopBridge?: unknown }).desktopBridge).toBeUndefined();
    expect(installDesktopBridge(null)).toBeUndefined();
    expect(installDesktopBridge(undefined)).toBeUndefined();
  });

  it("mounts once inside a Tauri webview and keeps the same bridge", () => {
    const host: Record<string, unknown> = {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => undefined) },
    };
    const bridge = installDesktopBridge(host);
    expect(bridge).toBeDefined();
    expect(host.desktopBridge).toBe(bridge);
    expect(installDesktopBridge(host)).toBe(bridge);
  });
});

describe("unsupported members", () => {
  it("rejects request members with the server-shaped unsupported error", async () => {
    const bridge = createDesktopBridge(fakeInternals());
    const error: unknown = await bridge.setTheme("dark").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
    expect((error as EnvironmentAuthorizationError).requiredPermission).toBe(
      UNSUPPORTED_PERMISSION,
    );
    expect((error as Error).message).toBe("setTheme is not available in OpenSeek yet.");
  });

  it("answers neutral values for synchronous getters instead of throwing", () => {
    const bridge = createDesktopBridge(fakeInternals());
    expect(bridge.getAppBranding()).toBeNull();
    expect(bridge.getRelayTelemetryEnabled()).toBeNull();
    expect(bridge.getPathForFile(new File([""], "dropped.txt"))).toBe("");
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual([]);
    expect(bridge.getLocalEnvironmentEnabled()).toBe(true);
    expect(bridge.getWindowZoomFactor()).toBe(1);
  });

  it("reports the sidecar the shell injected as the primary local environment", () => {
    const bridge = createDesktopBridge(fakeInternals(), {
      __OPENSEEK_LOCAL_ENVIRONMENT__: {
        httpBaseUrl: "http://127.0.0.1:4100/",
        wsBaseUrl: "ws://127.0.0.1:4100/",
      },
    });
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual([
      {
        id: "primary",
        label: "Local environment",
        httpBaseUrl: "http://127.0.0.1:4100/",
        wsBaseUrl: "ws://127.0.0.1:4100/",
      },
    ]);
    const partial = createDesktopBridge(fakeInternals(), {
      __OPENSEEK_LOCAL_ENVIRONMENT__: { httpBaseUrl: "http://127.0.0.1:4100/" },
    });
    expect(partial.getLocalEnvironmentBootstraps()).toEqual([]);
  });

  it("delivers native menu actions and stops after unsubscribe", async () => {
    const handlers: Array<(event: { payload: unknown }) => void> = [];
    const stopped = vi.fn();
    const listen = vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
      expect(event).toBe("openseek-menu-action");
      handlers.push(handler);
      return stopped;
    });
    const bridge = createDesktopBridge(fakeInternals(), {}, listen);
    const seen: string[] = [];
    const unsubscribe = bridge.onMenuAction((action) => seen.push(action));
    await Promise.resolve();
    handlers[0]?.({ payload: "open-settings" });
    handlers[0]?.({ payload: 42 });
    unsubscribe();
    handlers[0]?.({ payload: "paste-as-text" });
    expect(seen).toEqual(["open-settings"]);
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("unsubscribing before the listen settles still stops it", async () => {
    const stopped = vi.fn();
    let settle: ((stop: () => void) => void) | undefined;
    const listen = vi.fn(
      () =>
        new Promise<() => void>((resolve) => {
          settle = resolve;
        }),
    );
    const bridge = createDesktopBridge(fakeInternals(), {}, listen);
    const unsubscribe = bridge.onMenuAction(() => {});
    unsubscribe();
    settle?.(stopped);
    await Promise.resolve();
    await Promise.resolve();
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("resolves a null bearer token instead of rejecting so httpLayer stays usable", async () => {
    const bridge = createDesktopBridge(fakeInternals());
    await expect(bridge.getLocalEnvironmentBearerToken()).resolves.toBeNull();
  });

  it("keeps optional and nested members absent so upstream ?. guards apply", () => {
    const bridge = createDesktopBridge(fakeInternals());
    expect(bridge.preview).toBeUndefined();
    expect(bridge.appleSpeech).toBeUndefined();
    expect(bridge.getPrimaryPasteEnabled).toBeUndefined();
    expect(bridge.getDatabaseMigrationProgress).toBeUndefined();
    expect(bridge.restartAudioService).toBeUndefined();
    expect(bridge.getHostEnvironmentId).toBeUndefined();
  });

  it("rejects nested group members with a dotted member name", async () => {
    const bridge = createDesktopBridge(fakeInternals());
    const error: unknown = await bridge.cliCommand.getState().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
    expect((error as Error).message).toBe("cliCommand.getState is not available in OpenSeek yet.");
    expect(bridge.appleSpeech).toBeUndefined();
  });

  it("keeps subscription members silent with a working unsubscribe", () => {
    const bridge = createDesktopBridge(fakeInternals());
    const listener = vi.fn();
    const unsubscribe = bridge.onUpdateState(listener);
    expect(typeof unsubscribe).toBe("function");
    expect(() => unsubscribe()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });

  it("marks only the implemented members as supported in the capability table", () => {
    expect(Object.keys(DESKTOP_BRIDGE_CAPABILITIES)).toHaveLength(87);
    expect(DESKTOP_BRIDGE_CAPABILITIES.openExternal).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.revealWindow).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.writeClipboardPng).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.pasteAsText).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.getClientPlatform).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.getClientSettings).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.setClientSettings).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.showContextMenu).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.pickFolder).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.pickProjectFavicon).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.pickThemeFiles).toBe(true);
    expect(DESKTOP_BRIDGE_CAPABILITIES.setTheme).toBe(false);
    expect(DESKTOP_BRIDGE_CAPABILITIES.getUpdateState).toBe(false);
    expect(DESKTOP_BRIDGE_CAPABILITIES.preview).toBe(false);
  });
});

describe("implemented members", () => {
  it("openExternal goes through the shell's gui_open_url command and reports failure as false", async () => {
    const bridge = createDesktopBridge(fakeInternals());
    invokeMock.mockResolvedValueOnce(true);
    await expect(bridge.openExternal("https://example.com")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("gui_open_url", { url: "https://example.com" });
    invokeMock.mockRejectedValueOnce(new Error("denied"));
    await expect(bridge.openExternal("https://example.com")).resolves.toBe(false);
  });

  it("revealWindow unminimizes and focuses the window", async () => {
    const { invoke } = recordingInternals();
    const bridge = createDesktopBridge({ invoke });
    await bridge.revealWindow();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "plugin:window|unminimize",
      "plugin:window|set_focus",
    ]);
  });

  it("reports platform information from the host navigator", () => {
    const bridge = createDesktopBridge(fakeInternals(), {
      navigator: {
        language: "en-US",
        languages: ["en-US", "de"],
        userAgentData: { platform: "macOS" },
      },
    });
    expect(bridge.getClientPlatform()).toBe("darwin");
    expect(bridge.getSystemLocale()).toBe("en-US");
    expect(bridge.getPreferredSystemLanguages()).toEqual(["en-US", "de"]);
  });

  it("falls back to the user agent string for the platform", () => {
    expect(
      detectClientPlatform({ navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)" } }),
    ).toBe("win32");
    expect(detectClientPlatform({})).toBe("linux");
  });

  it("delegates client settings to the browser persistence layer", async () => {
    const store = new Map<string, string>();
    const localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;
    vi.stubGlobal("window", { localStorage });
    try {
      const bridge = createDesktopBridge(fakeInternals());
      expect(await bridge.getClientSettings()).toBeNull();
      const settings = { ...DEFAULT_CLIENT_SETTINGS, notificationMode: "sound" as const };
      await bridge.setClientSettings(settings);
      expect(await bridge.getClientSettings()).toEqual(settings);
      expect(readBrowserClientSettings()).toEqual(settings);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("delegates the context menu to the DOM fallback", () => {
    const bridge = createDesktopBridge(fakeInternals());
    expect(bridge.showContextMenu).toBe(showContextMenuFallback);
  });
});

describe("module-load safety", () => {
  it("lets branding.ts read the bridge at module load without throwing", async () => {
    vi.resetModules();
    const host: Record<string, unknown> = {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => undefined) },
      navigator: {},
    };
    installDesktopBridge(host);
    vi.stubGlobal("window", host);
    try {
      const branding = await import("../branding");
      expect(typeof branding.APP_BASE_NAME).toBe("string");
      expect(branding.APP_BASE_NAME.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
