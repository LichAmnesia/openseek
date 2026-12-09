// F06: the desktop bridge's dialog/notification/open members map onto the shell's
// custom commands. `@tauri-apps/api/core`'s invoke is mocked so the tests pin the
// command names and the camelCase argument objects the `#[tauri::command]` macro
// expects on the Rust side (snake_case parameters).

import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDesktopBridge, installDesktopBridge } from "./desktopBridge";
import { installNativeNotifications, TauriNotification } from "./notifications";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

const invokeMock = vi.mocked(invoke);

const FAVICON_EXTENSIONS = [
  "avif",
  "bmp",
  "gif",
  "ico",
  "heic",
  "heif",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "tif",
  "tiff",
  "webp",
  "icns",
];

function bridge() {
  // The F06 members talk through `@tauri-apps/api/core`, so the injected internals
  // only need to exist for the F05 members.
  return createDesktopBridge({ invoke: vi.fn(async () => undefined) });
}

describe("pickFolder", () => {
  it("opens the directory picker without a default path when no options are given", async () => {
    invokeMock.mockResolvedValueOnce("/Users/dev/project");
    await expect(bridge().pickFolder()).resolves.toBe("/Users/dev/project");
    expect(invokeMock).toHaveBeenCalledWith("gui_pick_directory", {});
  });

  it("passes initialPath through for the picker", async () => {
    invokeMock.mockResolvedValueOnce(null);
    await expect(bridge().pickFolder({ initialPath: "/tmp/workspaces" })).resolves.toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("gui_pick_directory", {
      initialPath: "/tmp/workspaces",
    });
  });
});

describe("pickProjectFavicon", () => {
  it("picks a single image file and returns only its path", async () => {
    invokeMock.mockResolvedValueOnce([
      { path: "/tmp/icon.png", name: "icon.png", size: 12, text: "" },
    ]);
    await expect(bridge().pickProjectFavicon("/tmp/project")).resolves.toBe("/tmp/icon.png");
    expect(invokeMock).toHaveBeenCalledWith("gui_pick_files", {
      initialPath: "/tmp/project",
      extensions: FAVICON_EXTENSIONS,
      multiple: false,
      includeText: false,
    });
  });

  it("returns null when the picker is cancelled or empty", async () => {
    invokeMock.mockResolvedValueOnce(null);
    await expect(bridge().pickProjectFavicon()).resolves.toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("gui_pick_files", {
      initialPath: null,
      extensions: FAVICON_EXTENSIONS,
      multiple: false,
      includeText: false,
    });
  });
});

describe("pickThemeFiles", () => {
  it("picks multiple JSON files and drops the path from the result", async () => {
    invokeMock.mockResolvedValueOnce([
      { path: "/tmp/a.json", name: "a.json", size: 4, text: "{}" },
      { path: "/tmp/b.json", name: "b.json", size: 900_000, text: "" },
    ]);
    await expect(bridge().pickThemeFiles()).resolves.toEqual([
      { name: "a.json", size: 4, text: "{}" },
      { name: "b.json", size: 900_000, text: "" },
    ]);
    expect(invokeMock).toHaveBeenCalledWith("gui_pick_files", {
      initialPath: null,
      extensions: ["json"],
      multiple: true,
      includeText: true,
    });
  });

  it("returns null when nothing is picked", async () => {
    invokeMock.mockResolvedValueOnce(null);
    await expect(bridge().pickThemeFiles()).resolves.toBeNull();
  });
});

describe("openExternal", () => {
  it("hands the URL to the shell's gui_open_url command", async () => {
    invokeMock.mockResolvedValueOnce(true);
    await expect(bridge().openExternal("vscode://file/tmp/project/main.ts")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("gui_open_url", {
      url: "vscode://file/tmp/project/main.ts",
    });
  });

  it("forwards a JetBrains remote-open link unchanged", async () => {
    const url = "jetbrains://gateway/ssh/environment?h=myhost&launchIde=true&ideHint=IU";
    invokeMock.mockResolvedValueOnce(true);
    await expect(bridge().openExternal(url)).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("gui_open_url", { url });
  });

  it("reports a refused or failing open as false", async () => {
    invokeMock.mockResolvedValueOnce(false);
    await expect(bridge().openExternal("file:///tmp/project")).resolves.toBe(false);
    invokeMock.mockRejectedValueOnce(new Error("ipc unavailable"));
    await expect(bridge().openExternal("https://example.com")).resolves.toBe(false);
  });
});

describe("native notifications", () => {
  it("replaces the host Notification constructor when installed", () => {
    const host: { Notification?: unknown } = { Notification: "web" };
    installNativeNotifications(host);
    expect(host.Notification).toBe(TauriNotification);
    expect(installNativeNotifications(null)).toBeUndefined();
  });

  it("posts through gui_show_notification and reports granted permission", async () => {
    invokeMock.mockResolvedValueOnce(true);
    expect(TauriNotification.permission).toBe("granted");
    await expect(TauriNotification.requestPermission()).resolves.toBe("granted");
    const notification = new TauriNotification("Thread finished", {
      body: "Fix the flaky test",
      tag: "abc123",
    });
    expect(invokeMock).toHaveBeenCalledWith("gui_show_notification", {
      title: "Thread finished",
      body: "Fix the flaky test",
    });
    expect(notification.title).toBe("Thread finished");
    expect(notification.body).toBe("Fix the flaky test");
    expect(notification.tag).toBe("abc123");
    expect(() => notification.close()).not.toThrow();
    const listener = vi.fn();
    notification.addEventListener("click", listener);
    expect(listener).not.toHaveBeenCalled();
  });

  it("swallows a failed post instead of leaving an unhandled rejection", async () => {
    invokeMock.mockRejectedValueOnce(new Error("no notification daemon"));
    const notification = new TauriNotification("Title");
    await Promise.resolve();
    expect(notification.body).toBe("");
  });

  it("installs the shim on the host when the bridge mounts in a Tauri webview", () => {
    const host: Record<string, unknown> = {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => undefined) },
      navigator: {},
    };
    expect(installDesktopBridge(host)).toBeDefined();
    expect(host.desktopBridge).toBeDefined();
    expect(host.Notification).toBe(TauriNotification);
  });

  it("leaves the host alone outside a Tauri webview", () => {
    const host: Record<string, unknown> = { Notification: "web" };
    expect(installDesktopBridge(host)).toBeUndefined();
    expect(host.Notification).toBe("web");
  });
});
