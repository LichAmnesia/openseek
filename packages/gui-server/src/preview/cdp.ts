// The server-side browser behind preview tabs (upstream apps/server/src/preview/ServerBrowser*
// @962ed9cb runs Playwright over a downloaded headless shell). OpenSeek drives a Chromium-family
// browser already on this computer over the DevTools protocol: headless, in its own profile
// folders, never the user's own browser profile.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const CANDIDATES: Record<string, string[]> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
};

/** The browser to run preview tabs in: OPENSEEK_PREVIEW_BROWSER, else a known install; null if none. */
export function findPreviewBrowser(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.OPENSEEK_PREVIEW_BROWSER?.trim();
  if (configured) return existsSync(configured) ? configured : null;
  return (CANDIDATES[process.platform] ?? []).find((path) => existsSync(path)) ?? null;
}

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** One DevTools connection to the browser; page commands go through their flattened session ids. */
export class CdpConnection {
  private next = 1;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private closedError: Error | null = null;

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { message?: string };
        sessionId?: string;
      };
      if (typeof message.id === "number") {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? "DevTools request failed"));
        else waiter.resolve(message.result ?? {});
        return;
      }
      if (!message.method) return;
      for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {}, message.sessionId);
    });
    socket.addEventListener("close", () => {
      this.closedError = new Error("The preview browser closed.");
      for (const waiter of this.pending.values()) waiter.reject(this.closedError);
      this.pending.clear();
      for (const listener of this.listeners.get("close") ?? []) listener({}, undefined);
    });
  }

  static open(url: string): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => resolve(new CdpConnection(socket)), { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not reach the preview browser.")), { once: true });
    });
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method: string, listener: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  close(): void {
    this.socket.close();
  }
}

export interface LaunchedBrowser {
  readonly cdp: CdpConnection;
  readonly process: ChildProcess;
  close(): void;
}

/** Starts the browser headless with its own profile folder and connects to it. */
export function launchPreviewBrowser(executable: string, profileRoot: string): Promise<LaunchedBrowser> {
  const userDataDir = join(profileRoot, "browser");
  mkdirSync(userDataDir, { recursive: true });
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--force-device-scale-factor=2",
      "--disable-blink-features=AutomationControlled",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  return new Promise((resolve, reject) => {
    let stderr = "";
    let started = false;
    const timer = setTimeout(() => fail(new Error("The preview browser did not start in time.")), 20_000);
    const fail = (error: Error) => {
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`The preview browser exited (${code}). ${stderr.slice(-400)}`)));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (started) return;
      stderr = (stderr + chunk).slice(-8_000);
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (!match) return;
      started = true;
      clearTimeout(timer);
      child.removeAllListeners("exit");
      CdpConnection.open(match[1]!).then(
        (cdp) =>
          resolve({
            cdp,
            process: child,
            close: () => {
              cdp.close();
              child.kill();
            },
          }),
        fail,
      );
    });
  });
}
