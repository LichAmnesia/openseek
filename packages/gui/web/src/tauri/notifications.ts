// Native system notifications for the Tauri webview (F06). WebKit (macOS) has no
// `Notification` API and Chromium-based webviews deny it without a permission
// handler, so inside a Tauri webview this module replaces the global constructor
// with one that posts through the shell's `gui_show_notification` command
// (osascript / notify-send / a Windows toast). The web build keeps the real API:
// `installDesktopBridge` only calls `installNativeNotifications` in a Tauri host.
//
// The shim covers the surface the UI uses: `permission`/`requestPermission`,
// `new Notification(title, { body, tag, … })`, `addEventListener("click", …)`,
// `close()`. Native notifications cannot report a click back to the renderer, so
// the click listener simply never fires; `close()` is a no-op because the OS owns
// the notification's lifetime once it is posted.

import { showNotification } from "./native";

export interface TauriNotificationOptions {
  readonly body?: string;
  readonly tag?: string;
  readonly silent?: boolean;
  readonly requireInteraction?: boolean;
}

export class TauriNotification extends EventTarget {
  static permission: NotificationPermission = "granted";

  static requestPermission(): Promise<NotificationPermission> {
    return Promise.resolve("granted");
  }

  readonly title: string;
  readonly body: string;
  readonly tag: string;
  onclick: ((this: TauriNotification, event: Event) => void) | null = null;
  onerror: ((this: TauriNotification, event: Event) => void) | null = null;

  constructor(title: string, options: TauriNotificationOptions = {}) {
    super();
    this.title = title;
    this.body = options.body ?? "";
    this.tag = options.tag ?? "";
    void showNotification(title, this.body).catch(() => undefined);
  }

  close(): void {}
}

/** Replaces `host.Notification` with the native shim; callers gate on the Tauri host. */
export function installNativeNotifications(host: unknown): void {
  if (host === null || typeof host !== "object") return;
  (host as { Notification?: unknown }).Notification = TauriNotification;
}
