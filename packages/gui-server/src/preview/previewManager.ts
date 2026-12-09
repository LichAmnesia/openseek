// Preview tabs (upstream apps/server/src/preview/Manager.ts + ServerBrowser.ts @962ed9cb): each
// thread's browser tabs, their snapshots and the events clients follow, with every tab a page in
// the server's headless browser. Viewers watch a tab over /api/preview-stream/ws as JPEG frames
// and drive it with mouse, keyboard and navigation messages (previewStream.ts).
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  FILL_PREVIEW_VIEWPORT,
  PreviewInvalidUrlError,
  PreviewSessionLookupError,
  truncatePreviewTitle,
  type PreviewEvent,
  type PreviewNavStatus,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
} from "@openseek-gui/contracts";
import { isPreviewUrlNormalizationError, newPreviewTabId, normalizePreviewUrl } from "@openseek-gui/shared/preview";

import { type CdpConnection, type LaunchedBrowser, launchPreviewBrowser } from "./cdp.ts";

const BROWSER_IDLE_CLOSE_MS = 5 * 60_000;
const DEFAULT_FILL = { width: 1280, height: 800 };
const MOBILE_PRESET = /iphone|pixel|samsung|galaxy|surface-duo/;

type Draft = PreviewEvent extends infer Event ? (Event extends { revision: number } ? Omit<Event, "revision" | "serverEpoch"> : never) : never;

export interface PreviewViewer {
  sendJson(message: Record<string, unknown>): void;
  sendFrame(jpeg: Uint8Array): void;
  close(code?: number, reason?: string): void;
  /** Frames are held while the viewer's page is hidden. */
  paused: boolean;
}

interface Tab {
  readonly threadId: string;
  readonly tabId: string;
  snapshot: PreviewSessionSnapshot;
  /** The page behind the tab, once it exists. */
  page: Promise<{ targetId: string; sessionId: string }> | null;
  /** The CSS size the page lays out at. */
  size: { width: number; height: number };
  readonly viewers: Set<PreviewViewer>;
  screencast: { maxWidth: number; maxHeight: number } | null;
  /** The frame CDP waits on an ack for. */
  unacked: number | null;
  lastFrame: Uint8Array | null;
  dialog: { type: string; message: string; defaultValue: string } | null;
  /** Who drives it: an agent that opened it through /mcp, or the user. */
  owner: "agent" | "human";
  /** What the page logged and fetched lately, and the agent's actions, for preview_snapshot. */
  readonly console: Array<{ level: string; text: string; timestamp: string; source?: string }>;
  readonly network: Map<string, { url: string; method: string; status: number | null; failed: boolean; errorText?: string; timestamp: string }>;
  readonly actions: Array<{ id: string; action: string; status: "running" | "succeeded" | "failed" | "interrupted"; startedAt: string; completedAt?: string; error?: string }>;
  /** A file picker the page opened, waiting for preview_act upload. */
  fileChooser: { backendNodeId: number; multiple: boolean } | null;
}

const RECENT_ENTRIES = 100;
const pushRecent = <T>(list: T[], entry: T) => {
  list.push(entry);
  if (list.length > RECENT_ENTRIES) list.splice(0, list.length - RECENT_ENTRIES);
};

export interface PreviewManagerOptions {
  /** The browser to run tabs in; null when there is none. */
  readonly executable: () => string | null;
  /** Where the browser keeps its profile. */
  readonly dataDir: string;
  /** Swaps the browser (tests). */
  readonly launch?: (executable: string, profileRoot: string) => Promise<LaunchedBrowser>;
}

const now = () => new Date().toISOString();
const key = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

function viewportSize(viewport: PreviewViewportSetting | undefined, fill: { width: number; height: number }) {
  return viewport === undefined || viewport._tag === "fill" ? fill : { width: viewport.width, height: viewport.height };
}

function normalizeUrl(raw: string): string {
  try {
    return normalizePreviewUrl(raw);
  } catch (cause) {
    if (isPreviewUrlNormalizationError(cause)) {
      throw new PreviewInvalidUrlError({
        inputLength: cause.inputLength,
        reason: cause.reason,
        ...(cause.protocol === undefined ? {} : { protocol: cause.protocol }),
        cause,
      });
    }
    throw new PreviewInvalidUrlError({ inputLength: raw.length, reason: "unexpected", cause });
  }
}

export class PreviewManager {
  readonly serverEpoch = randomUUID();
  private revision = 0;
  private readonly tabs = new Map<string, Tab>();
  private readonly bySession = new Map<string, Tab>();
  private readonly listeners = new Set<(event: PreviewEvent) => void>();
  private browser: Promise<LaunchedBrowser> | null = null;
  private readonly contexts = new Map<string, Promise<string>>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private launchedPid: number | null = null;
  /** The palettes viewers report for HTML previews, latest last, by thread. */
  readonly htmlThemes = new Map<string, Set<unknown>>();

  constructor(private readonly options: PreviewManagerOptions) {}

  get available(): boolean {
    return this.options.executable() !== null;
  }

  subscribe(listener: (event: PreviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(draft: Draft): void {
    this.revision += 1;
    const event = { ...draft, revision: this.revision, serverEpoch: this.serverEpoch } as PreviewEvent;
    for (const listener of this.listeners) listener(event);
  }

  private tab(threadId: string, tabId: string): Tab {
    const tab = this.tabs.get(key(threadId, tabId));
    if (!tab) throw new PreviewSessionLookupError({ threadId, tabId });
    return tab;
  }

  private update(tab: Tab, patch: Partial<PreviewSessionSnapshot>, type: "navigated" | "resized" = "navigated", request?: Record<string, unknown>): void {
    tab.snapshot = { ...tab.snapshot, ...patch, updatedAt: now() };
    this.publish({
      type,
      threadId: tab.threadId,
      tabId: tab.tabId,
      createdAt: tab.snapshot.updatedAt,
      snapshot: tab.snapshot,
      ...(request ? { request } : {}),
    } as Draft);
  }

  list(threadId: string) {
    return {
      sessions: [...this.tabs.values()].filter((tab) => tab.threadId === threadId).map((tab) => tab.snapshot),
      serverEpoch: this.serverEpoch,
      revision: this.revision,
    };
  }

  open(input: {
    threadId: string;
    url?: string;
    viewport?: PreviewViewportSetting;
    profileId?: string;
    colorScheme?: PreviewSessionSnapshot["colorScheme"];
    zoomFactor?: PreviewSessionSnapshot["zoomFactor"];
    reveal?: boolean;
    owner?: "agent" | "human";
  }): PreviewSessionSnapshot {
    const url = input.url === undefined ? undefined : normalizeUrl(input.url);
    // A tab id names this server run, so a client never binds a stale surface after a restart.
    const tabId = `${newPreviewTabId()}_${this.serverEpoch}`;
    const viewport = input.viewport ?? FILL_PREVIEW_VIEWPORT;
    const snapshot: PreviewSessionSnapshot = {
      threadId: input.threadId,
      tabId,
      navStatus: url ? { _tag: "Loading", url, title: "" } : { _tag: "Idle" },
      canGoBack: false,
      canGoForward: false,
      viewport,
      ...(input.profileId === undefined ? {} : { profileId: input.profileId as never }),
      runtime: "server",
      headless: true,
      ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
      ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
      ...(input.reveal === undefined ? {} : { reveal: input.reveal }),
      updatedAt: now(),
    };
    const tab: Tab = {
      threadId: input.threadId,
      tabId,
      snapshot,
      page: null,
      size: viewportSize(viewport, DEFAULT_FILL),
      viewers: new Set(),
      screencast: null,
      unacked: null,
      lastFrame: null,
      dialog: null,
      owner: input.owner ?? "human",
      console: [],
      network: new Map(),
      actions: [],
      fileChooser: null,
    };
    this.tabs.set(key(input.threadId, tabId), tab);
    this.publish({ type: "opened", threadId: input.threadId, tabId, createdAt: snapshot.updatedAt, snapshot });
    tab.page = this.createPage(tab, url);
    tab.page.catch((error: unknown) => {
      const description = error instanceof Error ? error.message : String(error);
      this.fail(tab, url ?? "about:blank", -1, description);
    });
    return snapshot;
  }

  private fail(tab: Tab, url: string, code: number, description: string): void {
    const title = tab.snapshot.navStatus._tag === "Idle" ? "" : tab.snapshot.navStatus.title;
    tab.snapshot = { ...tab.snapshot, navStatus: { _tag: "LoadFailed", url, title, code, description }, updatedAt: now() };
    this.publish({ type: "failed", threadId: tab.threadId, tabId: tab.tabId, createdAt: tab.snapshot.updatedAt, url, title, code, description });
  }

  private async cdp(): Promise<CdpConnection> {
    clearTimeout(this.idleTimer);
    if (!this.browser) {
      const executable = this.options.executable();
      if (!executable) throw new Error("No Chrome, Chromium, Edge or Brave was found for previews. Set OPENSEEK_PREVIEW_BROWSER to one.");
      const launched = (this.options.launch ?? launchPreviewBrowser)(executable, join(this.options.dataDir, "preview-browser"));
      this.browser = launched;
      launched.then(
        (browser) => {
          this.launchedPid = browser.process.pid ?? null;
          browser.process.once?.("exit", () => {
            if (this.browser === launched) this.launchedPid = null;
          });
          browser.cdp.on("Page.screencastFrame", (params, sessionId) => this.onFrame(params, sessionId));
          browser.cdp.on("Page.frameStartedLoading", (params, sessionId) => this.onLoading(params, sessionId));
          browser.cdp.on("Page.loadEventFired", (_params, sessionId) => void this.refresh(sessionId));
          browser.cdp.on("Page.navigatedWithinDocument", (_params, sessionId) => void this.refresh(sessionId));
          // A page restored from the back-forward cache fires no load event.
          browser.cdp.on("Page.frameStoppedLoading", (_params, sessionId) => void this.refresh(sessionId));
          browser.cdp.on("Page.frameNavigated", (params, sessionId) => this.onNavigated(params, sessionId));
          browser.cdp.on("Page.javascriptDialogOpening", (params, sessionId) => this.onDialog(params, sessionId));
          browser.cdp.on("Page.javascriptDialogClosed", (_params, sessionId) => this.onDialog(null, sessionId));
          browser.cdp.on("Runtime.consoleAPICalled", (params, sessionId) => this.onConsole(params, sessionId));
          browser.cdp.on("Runtime.exceptionThrown", (params, sessionId) => this.onException(params, sessionId));
          browser.cdp.on("Network.requestWillBeSent", (params, sessionId) => this.onRequest(params, sessionId));
          browser.cdp.on("Network.responseReceived", (params, sessionId) => this.onResponse(params, sessionId));
          browser.cdp.on("Network.loadingFailed", (params, sessionId) => this.onRequestFailed(params, sessionId));
          browser.cdp.on("Page.fileChooserOpened", (params, sessionId) => {
            const tab = sessionId ? this.bySession.get(sessionId) : undefined;
            if (tab && typeof params.backendNodeId === "number") tab.fileChooser = { backendNodeId: params.backendNodeId, multiple: params.mode === "selectMultiple" };
          });
          browser.cdp.on("close", () => {
            if (this.browser === launched) this.browser = null;
            this.contexts.clear();
          });
        },
        () => {
          if (this.browser === launched) this.browser = null;
        },
      );
    }
    return (await this.browser).cdp;
  }

  /** The browser context of a profile: the browser's own for the default, else a separate one. */
  private context(cdp: CdpConnection, profileId: string | undefined): Promise<string | undefined> {
    if (profileId === undefined || profileId === "default") return Promise.resolve(undefined);
    let context = this.contexts.get(profileId);
    if (!context) {
      context = cdp.send("Target.createBrowserContext", { disposeOnDetach: false }).then((result) => String(result.browserContextId));
      this.contexts.set(profileId, context);
      context.catch(() => this.contexts.delete(profileId));
    }
    return context;
  }

  private async createPage(tab: Tab, url: string | undefined): Promise<{ targetId: string; sessionId: string }> {
    const cdp = await this.cdp();
    const browserContextId = await this.context(cdp, tab.snapshot.profileId);
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      ...(browserContextId ? { browserContextId } : {}),
    });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = { targetId: String(targetId), sessionId: String(sessionId) };
    if (!this.tabs.has(key(tab.threadId, tab.tabId))) {
      // Closed while it opened.
      await cdp.send("Target.closeTarget", { targetId: page.targetId }).catch(() => undefined);
      return page;
    }
    this.bySession.set(page.sessionId, tab);
    await cdp.send("Page.enable", {}, page.sessionId);
    // Logs, requests and file pickers, for agents reading the page (preview/automation.ts).
    await cdp.send("Runtime.enable", {}, page.sessionId).catch(() => undefined);
    await cdp.send("Network.enable", {}, page.sessionId).catch(() => undefined);
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, page.sessionId).catch(() => undefined);
    await this.applyViewport(cdp, page.sessionId, tab);
    await this.applyAppearance(cdp, page.sessionId, tab);
    if (url) await this.navigate(tab, url, page);
    return page;
  }

  private async applyViewport(cdp: CdpConnection, sessionId: string, tab: Tab): Promise<void> {
    const viewport = tab.snapshot.viewport;
    const mobile = viewport?._tag === "preset" && MOBILE_PRESET.test(viewport.presetId);
    const zoom = tab.snapshot.zoomFactor ?? 1;
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: Math.round(tab.size.width / zoom),
        height: Math.round(tab.size.height / zoom),
        deviceScaleFactor: 2 * zoom,
        mobile,
      },
      sessionId,
    );
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }, sessionId).catch(() => undefined);
    for (const viewer of tab.viewers) viewer.sendJson({ type: "viewport", width: tab.size.width, height: tab.size.height });
  }

  private async applyAppearance(cdp: CdpConnection, sessionId: string, tab: Tab): Promise<void> {
    const scheme = tab.snapshot.colorScheme;
    await cdp.send(
      "Emulation.setEmulatedMedia",
      { features: scheme === undefined || scheme === "system" ? [] : [{ name: "prefers-color-scheme", value: scheme }] },
      sessionId,
    );
  }

  private async navigate(tab: Tab, url: string, page?: { sessionId: string }): Promise<void> {
    const cdp = await this.cdp();
    const target = page ?? (await tab.page);
    if (!target) return;
    this.update(tab, { navStatus: { _tag: "Loading", url, title: "" } });
    const result = await cdp.send("Page.navigate", { url }, target.sessionId);
    if (typeof result.errorText === "string" && result.errorText !== "" && result.errorText !== "net::ERR_ABORTED") {
      this.fail(tab, url, -2, result.errorText);
    }
  }

  private onLoading(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab || tab.snapshot.navStatus._tag === "Loading") return;
    void this.cdp()
      .then((cdp) => cdp.send("Target.getTargetInfo", {}, sessionId))
      .then((info) => {
        const target = (info.targetInfo ?? {}) as { url?: string; title?: string };
        // The frame that started loading is the page's own only when no frame id says otherwise.
        if (typeof params.frameId === "string" && params.frameId !== (info.targetInfo as { targetId?: string } | undefined)?.targetId) return;
        this.update(tab, { navStatus: { _tag: "Loading", url: target.url || "about:blank", title: truncatePreviewTitle(target.title ?? "") } });
      })
      .catch(() => undefined);
  }

  /** Reads the page's address, title and history into the snapshot. */
  private async refresh(sessionId: string | undefined): Promise<void> {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab || !sessionId) return;
    try {
      const cdp = await this.cdp();
      const [info, history] = await Promise.all([
        cdp.send("Target.getTargetInfo", {}, sessionId),
        cdp.send("Page.getNavigationHistory", {}, sessionId),
      ]);
      const target = (info.targetInfo ?? {}) as { url?: string; title?: string };
      const index = Number(history.currentIndex ?? 0);
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const url = target.url || "about:blank";
      const navStatus: PreviewNavStatus =
        url === "about:blank" && tab.snapshot.navStatus._tag === "Idle"
          ? { _tag: "Idle" }
          : { _tag: "Success", url, title: truncatePreviewTitle(target.title ?? "") };
      // The blank page every tab starts on is not somewhere to go back to.
      const earlier = (entries as Array<{ url?: string }>).slice(0, index);
      const canGoBack = earlier.some((entry) => entry.url !== "about:blank");
      const canGoForward = index < entries.length - 1;
      const current = tab.snapshot;
      if (JSON.stringify(current.navStatus) === JSON.stringify(navStatus) && current.canGoBack === canGoBack && current.canGoForward === canGoForward) return;
      this.update(tab, { navStatus, canGoBack, canGoForward });
    } catch {
      // The page closed meanwhile.
    }
  }

  /**
   * A navigation to another site moves the page into a new renderer, which a screencast started
   * before it does not follow: start it again there.
   */
  private onNavigated(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    const frame = params.frame as { parentId?: string } | undefined;
    if (!tab || !tab.screencast || frame?.parentId !== undefined) return;
    const screencast = tab.screencast;
    void this.withPage(tab, async (cdp, page) => {
      await cdp.send("Page.stopScreencast", {}, page).catch(() => undefined);
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, ...screencast, everyNthFrame: 1 }, page);
    });
  }

  private onDialog(params: Record<string, unknown> | null, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab) return;
    tab.dialog = params
      ? { type: String(params.type ?? "alert"), message: String(params.message ?? ""), defaultValue: String(params.defaultPrompt ?? "") }
      : null;
    for (const viewer of tab.viewers) viewer.sendJson(this.control(tab));
  }

  private onConsole(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab) return;
    const args = Array.isArray(params.args) ? (params.args as Array<{ value?: unknown; description?: string }>) : [];
    const text = args.map((arg) => (arg.value !== undefined ? (typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value)) : (arg.description ?? ""))).join(" ");
    pushRecent(tab.console, { level: String(params.type ?? "log"), text: text.slice(0, 2_000), timestamp: now() });
  }

  private onException(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab) return;
    const details = (params.exceptionDetails ?? {}) as { text?: string; url?: string; exception?: { description?: string } };
    pushRecent(tab.console, {
      level: "error",
      text: (details.exception?.description ?? details.text ?? "Uncaught exception").slice(0, 2_000),
      timestamp: now(),
      ...(details.url ? { source: details.url } : {}),
    });
  }

  private onRequest(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    const request = params.request as { url?: string; method?: string } | undefined;
    if (!tab || !request?.url || request.url.startsWith("data:")) return;
    tab.network.set(String(params.requestId), { url: request.url.slice(0, 2_000), method: request.method ?? "GET", status: null, failed: false, timestamp: now() });
    if (tab.network.size > RECENT_ENTRIES) tab.network.delete(tab.network.keys().next().value!);
  }

  private onResponse(params: Record<string, unknown>, sessionId: string | undefined): void {
    const entry = sessionId ? this.bySession.get(sessionId)?.network.get(String(params.requestId)) : undefined;
    if (entry) entry.status = Number((params.response as { status?: number } | undefined)?.status ?? 0);
  }

  private onRequestFailed(params: Record<string, unknown>, sessionId: string | undefined): void {
    const entry = sessionId ? this.bySession.get(sessionId)?.network.get(String(params.requestId)) : undefined;
    if (!entry) return;
    entry.failed = true;
    if (typeof params.errorText === "string") entry.errorText = params.errorText;
  }

  /** A thread's tabs, oldest first. */
  tabsOf(threadId: string): Tab[] {
    return [...this.tabs.values()].filter((tab) => tab.threadId === threadId);
  }

  /** The tab, or null when it is gone. */
  find(threadId: string, tabId: string): Tab | null {
    return this.tabs.get(key(threadId, tabId)) ?? null;
  }

  /** The browser connection and page session of a tab, for automation. */
  async pageOf(tab: Tab): Promise<{ cdp: CdpConnection; sessionId: string }> {
    const page = await tab.page;
    if (!page) throw new Error("The tab has no page.");
    return { cdp: await this.cdp(), sessionId: page.sessionId };
  }

  /** Loads `url` in a tab, as the address bar does. */
  async goTo(tab: Tab, url: string): Promise<void> {
    await this.navigate(tab, normalizeUrl(url));
  }

  /** Shows a tab to the user that an agent opened in the background, or the reverse. */
  reveal(tab: Tab, reveal: boolean): void {
    this.update(tab, { reveal });
  }

  control(tab: Tab): Record<string, unknown> {
    return { type: "control", canOperate: true, controller: "you", generation: 1, dialog: tab.dialog };
  }

  private onFrame(params: Record<string, unknown>, sessionId: string | undefined): void {
    const tab = sessionId ? this.bySession.get(sessionId) : undefined;
    if (!tab || typeof params.data !== "string") return;
    const jpeg = new Uint8Array(Buffer.from(params.data, "base64"));
    tab.lastFrame = jpeg;
    tab.unacked = Number(params.sessionId);
    const watching = [...tab.viewers].filter((viewer) => !viewer.paused);
    for (const viewer of watching) viewer.sendFrame(jpeg);
    // Nobody to ack it: keep the page's frames flowing for the next viewer.
    if (watching.length === 0) this.ack(tab);
  }

  /** A viewer painted the last frame; the page may send the next. */
  ack(tab: Tab): void {
    const frame = tab.unacked;
    if (frame === null || !tab.page) return;
    tab.unacked = null;
    void Promise.all([this.cdp(), tab.page])
      .then(([cdp, page]) => cdp.send("Page.screencastFrameAck", { sessionId: frame }, page.sessionId))
      .catch(() => undefined);
  }

  /** Adds a viewer; returns the tab it watches, or null for an unknown tab. */
  attach(threadId: string, tabId: string, viewer: PreviewViewer, cap: { maxWidth: number; maxHeight: number }): Tab | null {
    const tab = this.tabs.get(key(threadId, tabId));
    if (!tab) return null;
    tab.viewers.add(viewer);
    viewer.sendJson(this.control(tab));
    viewer.sendJson({ type: "viewport", width: tab.size.width, height: tab.size.height });
    if (tab.lastFrame && !viewer.paused) viewer.sendFrame(tab.lastFrame);
    const wanted = { maxWidth: Math.min(cap.maxWidth, 3840), maxHeight: Math.min(cap.maxHeight, 3840) };
    if (!tab.screencast || tab.screencast.maxWidth < wanted.maxWidth || tab.screencast.maxHeight < wanted.maxHeight) {
      tab.screencast = wanted;
      void this.withPage(tab, async (cdp, sessionId) => {
        await cdp.send("Page.stopScreencast", {}, sessionId).catch(() => undefined);
        await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, ...wanted, everyNthFrame: 1 }, sessionId);
      });
    }
    return tab;
  }

  detach(tab: Tab, viewer: PreviewViewer): void {
    tab.viewers.delete(viewer);
    if (tab.viewers.size > 0) return;
    tab.screencast = null;
    void this.withPage(tab, (cdp, sessionId) => cdp.send("Page.stopScreencast", {}, sessionId));
  }

  private async withPage<T>(tab: Tab, run: (cdp: CdpConnection, sessionId: string) => Promise<T>): Promise<T | undefined> {
    try {
      const page = await tab.page;
      if (!page) return undefined;
      return await run(await this.cdp(), page.sessionId);
    } catch {
      return undefined;
    }
  }

  /** One message from a tab's viewer. */
  async input(tab: Tab, message: Record<string, unknown>, viewer: PreviewViewer): Promise<void> {
    const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    await this.withPage(tab, async (cdp, sessionId) => {
      switch (message.type) {
        case "mouse": {
          const type = message.action === "down" ? "mousePressed" : message.action === "up" ? "mouseReleased" : "mouseMoved";
          await cdp.send(
            "Input.dispatchMouseEvent",
            {
              type,
              x: num(message.x),
              y: num(message.y),
              button: typeof message.button === "string" ? message.button : "none",
              buttons: num(message.buttons),
              clickCount: num(message.clickCount),
              modifiers: num(message.modifiers),
            },
            sessionId,
          );
          return;
        }
        case "wheel":
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseWheel", x: num(message.x), y: num(message.y), deltaX: num(message.deltaX), deltaY: num(message.deltaY), modifiers: num(message.modifiers) },
            sessionId,
          );
          return;
        case "key": {
          const text = typeof message.text === "string" ? message.text : undefined;
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: message.action === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
              key: String(message.key ?? ""),
              code: String(message.code ?? ""),
              ...(typeof message.keyCode === "number" ? { windowsVirtualKeyCode: message.keyCode } : {}),
              ...(text && message.action !== "up" ? { text } : {}),
              modifiers: num(message.modifiers),
            },
            sessionId,
          );
          return;
        }
        case "text":
          if (typeof message.text === "string") await cdp.send("Input.insertText", { text: message.text }, sessionId);
          return;
        case "navigate":
          if (typeof message.url === "string") {
            try {
              await this.navigate(tab, normalizeUrl(message.url));
            } catch {
              // An address the bar should not have sent; nothing loads.
            }
          }
          return;
        case "history": {
          const history = await cdp.send("Page.getNavigationHistory", {}, sessionId);
          const entries = (Array.isArray(history.entries) ? history.entries : []) as Array<{ id: number }>;
          const entry = entries[Number(history.currentIndex ?? 0) + (message.delta === -1 ? -1 : 1)];
          if (entry) await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
          return;
        }
        case "reload":
          await cdp.send("Page.reload", { ignoreCache: message.ignoreCache === true }, sessionId);
          return;
        case "stopLoading":
          await cdp.send("Page.stopLoading", {}, sessionId);
          await this.refresh(sessionId);
          return;
        case "resize": {
          if (tab.snapshot.viewport?._tag !== "fill" && tab.snapshot.viewport !== undefined) return;
          const width = Math.max(1, Math.round(num(message.width)));
          const height = Math.max(1, Math.round(num(message.height)));
          if (width === tab.size.width && height === tab.size.height) return;
          tab.size = { width, height };
          await this.applyViewport(cdp, sessionId, tab);
          return;
        }
        case "probe": {
          const x = num(message.x);
          const y = num(message.y);
          const result = await cdp.send(
            "Runtime.evaluate",
            {
              expression: `(() => { const el = document.elementFromPoint(${x}, ${y}); return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)); })()`,
              returnByValue: true,
            },
            sessionId,
          );
          viewer.sendJson({ type: "probe", x, y, editable: (result.result as { value?: unknown } | undefined)?.value === true });
          return;
        }
        case "dialog":
          await cdp.send(
            "Page.handleJavaScriptDialog",
            { accept: message.accept === true, ...(typeof message.promptText === "string" ? { promptText: message.promptText } : {}) },
            sessionId,
          );
          return;
        case "takeControl":
        case "releaseControl":
          viewer.sendJson(this.control(tab));
          return;
        default:
      }
    });
  }

  resize(input: { threadId: string; tabId: string; viewport: PreviewViewportSetting }): PreviewSessionSnapshot {
    const tab = this.tab(input.threadId, input.tabId);
    tab.size = viewportSize(input.viewport, input.viewport._tag === "fill" && tab.snapshot.viewport?._tag === "fill" ? tab.size : DEFAULT_FILL);
    this.update(tab, { viewport: input.viewport }, "resized");
    void this.withPage(tab, (cdp, sessionId) => this.applyViewport(cdp, sessionId, tab));
    return tab.snapshot;
  }

  adjust(input: {
    threadId: string;
    tabId: string;
    colorScheme?: PreviewSessionSnapshot["colorScheme"];
    zoomFactor?: PreviewSessionSnapshot["zoomFactor"];
    hardReload?: boolean;
    clear?: "cookies" | "cache";
  }): PreviewSessionSnapshot {
    const tab = this.tab(input.threadId, input.tabId);
    const request = {
      ...(input.hardReload ? { hardReload: true } : {}),
      ...(input.clear ? { clear: input.clear } : {}),
    };
    this.update(
      tab,
      {
        ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
        ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
      },
      "resized",
      Object.keys(request).length > 0 ? request : undefined,
    );
    void this.withPage(tab, async (cdp, sessionId) => {
      if (input.colorScheme !== undefined) await this.applyAppearance(cdp, sessionId, tab);
      if (input.zoomFactor !== undefined) await this.applyViewport(cdp, sessionId, tab);
      if (input.clear === "cookies") await cdp.send("Network.clearBrowserCookies", {}, sessionId);
      if (input.clear === "cache") await cdp.send("Network.clearBrowserCache", {}, sessionId);
      if (input.hardReload) await cdp.send("Page.reload", { ignoreCache: true }, sessionId);
    });
    return tab.snapshot;
  }

  /** Closes one tab, or every tab of the thread. */
  close(input: { threadId: string; tabId?: string }): void {
    const tabs =
      input.tabId === undefined
        ? [...this.tabs.values()].filter((tab) => tab.threadId === input.threadId)
        : [this.tab(input.threadId, input.tabId)];
    for (const tab of tabs) {
      this.tabs.delete(key(tab.threadId, tab.tabId));
      for (const viewer of tab.viewers) viewer.close(1000, "closed");
      tab.viewers.clear();
      void tab.page
        ?.then(async (page) => {
          this.bySession.delete(page.sessionId);
          const cdp = await this.cdp();
          await cdp.send("Target.closeTarget", { targetId: page.targetId });
        })
        .catch(() => undefined)
        .finally(() => this.closeIdleBrowser());
      this.publish({ type: "closed", threadId: tab.threadId, tabId: tab.tabId, createdAt: now() });
    }
  }

  private closeIdleBrowser(): void {
    if (this.tabs.size > 0 || !this.browser) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.tabs.size > 0 || !this.browser) return;
      const browser = this.browser;
      this.browser = null;
      this.contexts.clear();
      void browser.then((launched) => launched.close(), () => undefined);
    }, BROWSER_IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  /** Deletes a profile's cookies and storage; its open tabs keep running. */
  async clearProfile(profileId: string): Promise<void> {
    if (!this.browser) return;
    const cdp = await this.cdp();
    const context = await this.context(cdp, profileId);
    await cdp.send("Storage.clearCookies", context ? { browserContextId: context } : {});
    if (!context) await cdp.send("Network.clearBrowserCache").catch(() => undefined);
  }

  /** The browser's process, while it runs; local server scans leave it out. */
  browserPids(): number[] {
    return this.launchedPid === null ? [] : [this.launchedPid];
  }

  shutdown(): void {
    clearTimeout(this.idleTimer);
    const browser = this.browser;
    this.browser = null;
    void browser?.then((launched) => launched.close(), () => undefined);
  }
}

export type PreviewTab = Tab;
