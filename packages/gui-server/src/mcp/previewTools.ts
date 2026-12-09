// preview_*: the browser preview for a thread's agents (upstream apps/server/src/mcp/toolkits/preview
// @962ed9cb, whose desktop or Playwright host does the work). Here every tab is a page in the
// server's headless browser (preview/previewManager.ts), so the tools drive it over the DevTools
// protocol and read it with preview/pageScript.ts. The user watches the same tab in the panel.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import {
  BrowserNavigationTarget,
  PreviewAutomationActInput,
  PreviewAutomationActInputs,
  PreviewAutomationDialogInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationResizeInput,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
  type PreviewAutomationStatus,
} from "@openseek-gui/contracts";
import { resolvePreviewViewport } from "@openseek-gui/shared/previewViewport";
import * as Schema from "effect/Schema";

import { PAGE_LIBRARY } from "../preview/pageScript.ts";
import type { PreviewManager, PreviewTab } from "../preview/previewManager.ts";
import { type McpCaller, type McpToolDefinition, McpToolError } from "./server.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_EVALUATE_BYTES = 64 * 1024;
const MAX_RECORDING_BYTES = 50 * 1024 * 1024;
const RECORDING_FPS = 5;
const MAX_RECORDING_FRAMES = RECORDING_FPS * 60 * 10;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type ActInput = Mutable<typeof PreviewAutomationActInput.Type>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();

/** PNG width and height from its header. */
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// Keys `press` knows by name; any one character presses itself.
const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Insert: { code: "Insert", keyCode: 45 },
  " ": { code: "Space", keyCode: 32, text: " " },
  Space: { code: "Space", keyCode: 32, text: " " },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, { code: `F${i + 1}`, keyCode: 112 + i }]),
  ),
};
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

function keyDefinition(key: string): { key: string; code: string; keyCode: number; text?: string } {
  const named = KEYS[key];
  if (named) return { key: key === "Space" ? " " : key, ...named };
  if ([...key].length === 1) {
    const upper = key.toUpperCase();
    const letter = /^[A-Z]$/.test(upper);
    const digit = /^[0-9]$/.test(key);
    return {
      key,
      code: letter ? `Key${upper}` : digit ? `Digit${key}` : "",
      keyCode: letter || digit ? upper.charCodeAt(0) : 0,
      text: key,
    };
  }
  throw new McpToolError(
    `Unknown key ${JSON.stringify(key)}. Use a single character or a name such as Enter, Tab, Escape, Backspace, ArrowDown or F5.`,
  );
}

export interface PreviewToolsOptions {
  readonly previews: PreviewManager;
  /** Where saved screenshots and recordings go. */
  readonly artifactsDir: string;
  /** Runs ffmpeg to encode recordings (tests swap it). */
  readonly encode?: (framesDir: string, fps: number, output: string) => Promise<void>;
}

interface Recording {
  readonly startedAt: string;
  readonly dir: string;
  frames: number;
  stopped: boolean;
  loop: Promise<void>;
}

function ffmpeg(framesDir: string, fps: number, output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-framerate",
        String(fps),
        "-i",
        join(framesDir, "f%05d.jpg"),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        output,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) =>
      reject(
        new McpToolError(`Recording needs ffmpeg on PATH to encode the video: ${error.message}`),
      ),
    );
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new McpToolError(`ffmpeg could not encode the recording: ${stderr.slice(-300)}`)),
    );
  });
}

export function previewTools(options: PreviewToolsOptions): McpToolDefinition[] {
  const { previews } = options;
  /** The tab each thread's agents last worked in, which calls without a tabId target. */
  const current = new Map<string, string>();
  const recordings = new Map<PreviewTab, Recording>();
  /** Each snapshot's refs carry its number, so refs stay unique across a tab's pages. */
  const generations = new WeakMap<PreviewTab, number>();
  const nextGeneration = (tab: PreviewTab) => {
    const next = (generations.get(tab) ?? 0) + 1;
    generations.set(tab, next);
    return next;
  };

  function resolveTab(caller: McpCaller, tabId: string | undefined, required: true): PreviewTab;
  function resolveTab(
    caller: McpCaller,
    tabId: string | undefined,
    required: false,
  ): PreviewTab | null;
  function resolveTab(
    caller: McpCaller,
    tabId: string | undefined,
    required: boolean,
  ): PreviewTab | null {
    if (tabId !== undefined) {
      const tab = previews.find(caller.threadId, tabId);
      if (!tab)
        throw new McpToolError(
          `No preview tab ${tabId} in this thread. preview_status lists them.`,
        );
      current.set(caller.threadId, tab.tabId);
      return tab;
    }
    const remembered = current.get(caller.threadId);
    const tab =
      (remembered ? previews.find(caller.threadId, remembered) : null) ??
      previews.tabsOf(caller.threadId).at(-1) ??
      null;
    if (!tab && required)
      throw new McpToolError("This thread has no preview tab. Open one with preview_open.");
    return tab;
  }

  async function page(tab: PreviewTab) {
    const { cdp, sessionId } = await previews.pageOf(tab);
    const send = (method: string, params: Record<string, unknown> = {}) =>
      cdp.send(method, params, sessionId);
    return { cdp, sessionId, send };
  }

  /** Calls the page library; a dialog holds the page's scripts, so ask for it to be answered first. */
  async function callPage<T>(tab: PreviewTab, method: string, args: unknown[] = []): Promise<T> {
    if (tab.dialog)
      throw new McpToolError(
        `A ${tab.dialog.type} dialog is open (${JSON.stringify(tab.dialog.message)}). Answer it with preview_dialog first.`,
      );
    const { send } = await page(tab);
    const call = `(${PAGE_LIBRARY})().${method}(...${JSON.stringify(args)})`;
    const result = await withTimeout(
      send("Runtime.evaluate", { expression: call, returnByValue: true, awaitPromise: true }),
      10_000,
      `${method} timed out in the page`,
    );
    const details = result.exceptionDetails as
      | { exception?: { description?: string }; text?: string }
      | undefined;
    if (details)
      throw new McpToolError(
        cleanError(details.exception?.description ?? details.text ?? "The page script failed."),
      );
    return (result.result as { value?: T } | undefined)?.value as T;
  }

  async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>(
          (_, reject) => (timer = setTimeout(() => reject(new McpToolError(message)), ms)),
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const cleanError = (description: string) =>
    description
      .replace(/^Error: /, "")
      .split("\n    at ")[0]!
      .trim();

  /** Waits until the tab's page loaded (or `readiness` says not to). */
  async function settle(
    tab: PreviewTab,
    readiness: "load" | "domContentLoaded" | "none" = "load",
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    await withTimeout(
      tab.page ?? Promise.resolve(null),
      timeoutMs,
      "The preview tab did not open in time.",
    );
    if (readiness === "none") return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (tab.dialog) return;
      if (tab.snapshot.navStatus._tag !== "Loading") return;
      if (readiness === "domContentLoaded") {
        const ready = await callPage<string>(tab, "readyState").catch(() => "loading");
        if (ready !== "loading") return;
      }
      await sleep(100);
    }
    throw new McpToolError(
      `The page was still loading after ${timeoutMs} ms. preview_status shows where it is.`,
    );
  }

  function status(caller: McpCaller, tab: PreviewTab | null): PreviewAutomationStatus {
    const tabs = previews.tabsOf(caller.threadId).map((each) => ({
      tabId: each.tabId as never,
      url: navUrl(each),
      owner: each.owner === "agent" ? ("agent" as const) : ("unclaimed" as const),
      ownedByCaller: each.owner === "agent",
      visible: each.viewers.size > 0,
      ...(each.snapshot.profileId === undefined ? {} : { profileId: each.snapshot.profileId }),
    }));
    if (!tab) {
      return {
        available: previews.available,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        tabs,
      };
    }
    const nav = tab.snapshot.navStatus;
    const visible = tab.viewers.size > 0;
    return {
      available: previews.available,
      visible,
      ...(visible
        ? {}
        : {
            notVisibleReason:
              "Nobody has this tab open in the browser panel right now. The user can open it from the thread's browser button.",
          }),
      tabId: tab.tabId as never,
      url: navUrl(tab),
      title: nav._tag === "Idle" ? null : nav.title,
      loading: nav._tag === "Loading",
      ...(nav._tag === "LoadFailed"
        ? { loadError: { url: nav.url, code: nav.code, description: nav.description } }
        : {}),
      control: {
        owner: tab.owner === "agent" ? "agent" : "unclaimed",
        ownedByCaller: tab.owner === "agent",
        generation: 1,
      },
      dialog: tab.dialog,
      ...(tab.snapshot.viewport === undefined ? {} : { viewportSetting: tab.snapshot.viewport }),
      viewport: {
        width: Math.max(1, Math.round(tab.size.width)),
        height: Math.max(1, Math.round(tab.size.height)),
      },
      fileChooser: tab.fileChooser ? { multiple: tab.fileChooser.multiple, accept: "" } : null,
      tabs,
    };
  }

  function navUrl(tab: PreviewTab): string | null {
    const nav = tab.snapshot.navStatus;
    return nav._tag === "Idle" ? null : nav.url;
  }

  /** Runs an action and keeps it in the tab's timeline for preview_snapshot. */
  async function act<T>(tab: PreviewTab, action: string, run: () => Promise<T>): Promise<T> {
    const entry: PreviewTab["actions"][number] = {
      id: `${Date.now().toString(36)}-${tab.actions.length}`,
      action,
      status: "running",
      startedAt: now(),
    };
    tab.actions.push(entry);
    if (tab.actions.length > 100) tab.actions.splice(0, tab.actions.length - 100);
    try {
      const result = await run();
      entry.status = "succeeded";
      return result;
    } catch (cause) {
      entry.status = "failed";
      entry.error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      entry.completedAt = now();
    }
  }

  /** Where an element's center is, once it is on the page, visible and enabled. */
  async function pointOf(
    tab: PreviewTab,
    locator: string | undefined,
    selector: string | undefined,
    timeoutMs: number,
  ) {
    const deadline = Date.now() + timeoutMs;
    let last: { missing?: boolean; hidden?: boolean; disabled?: boolean; x?: number; y?: number } =
      {};
    for (;;) {
      last = await callPage(tab, "point", [locator ?? null, selector ?? null]);
      if (typeof last.x === "number" && typeof last.y === "number") return { x: last.x, y: last.y };
      if (Date.now() > deadline) break;
      await sleep(100);
    }
    const what = locator ?? selector;
    throw new McpToolError(
      last.missing
        ? `Nothing matches ${what} after ${timeoutMs} ms.`
        : last.hidden
          ? `${what} is not visible.`
          : `${what} is disabled.`,
    );
  }

  async function mouse(
    tab: PreviewTab,
    type: string,
    x: number,
    y: number,
    extra: Record<string, unknown> = {},
  ) {
    const { send } = await page(tab);
    await untilDialog(tab, send("Input.dispatchMouseEvent", { type, x, y, ...extra }));
  }

  /** Input the page answers with alert() stays pending until the dialog closes: stop waiting then. */
  async function untilDialog<T>(tab: PreviewTab, pending: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setInterval> | undefined;
    const opened = new Promise<undefined>((resolve) => {
      timer = setInterval(() => tab.dialog && resolve(undefined), 50);
    });
    pending.catch(() => undefined);
    try {
      return await Promise.race([pending, opened]);
    } finally {
      clearInterval(timer);
    }
  }

  async function click(
    tab: PreviewTab,
    x: number,
    y: number,
    button: "left" | "right" | "middle",
    clickCount: number,
  ) {
    const buttons = { left: 1, right: 2, middle: 4 }[button];
    await mouse(tab, "mouseMoved", x, y);
    for (let count = 1; count <= clickCount && !tab.dialog; count++) {
      await mouse(tab, "mousePressed", x, y, { button, buttons, clickCount: count });
      await mouse(tab, "mouseReleased", x, y, { button, buttons: 0, clickCount: count });
    }
  }

  async function press(tab: PreviewTab, key: string, modifiers: readonly string[]) {
    const { send } = await page(tab);
    const definition = keyDefinition(key);
    const bits = modifiers.reduce(
      (sum, name) => sum | (MODIFIER_BITS[name as keyof typeof MODIFIER_BITS] ?? 0),
      0,
    );
    // A shortcut such as Control+A types nothing.
    const text = bits & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta) ? undefined : definition.text;
    const base = {
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
      modifiers: bits,
    };
    await untilDialog(
      tab,
      send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        ...base,
        ...(text ? { text, unmodifiedText: text } : {}),
      }),
    );
    if (tab.dialog) return;
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async function runAction(
    tab: PreviewTab,
    action: keyof typeof PreviewAutomationActInputs,
    input: Record<string, unknown>,
  ) {
    const timeoutMs = typeof input.timeoutMs === "number" ? input.timeoutMs : DEFAULT_TIMEOUT_MS;
    const locator = input.locator as string | undefined;
    const selector = input.selector as string | undefined;
    const target = async () =>
      typeof input.x === "number" && typeof input.y === "number"
        ? { x: input.x, y: input.y }
        : pointOf(tab, locator, selector, timeoutMs);
    switch (action) {
      case "click": {
        const { x, y } = await target();
        await click(
          tab,
          x,
          y,
          (input.button as "left" | "right" | "middle" | undefined) ?? "left",
          (input.clickCount as number | undefined) ?? 1,
        );
        return {};
      }
      case "hover": {
        const { x, y } = await target();
        await mouse(tab, "mouseMoved", x, y);
        return {};
      }
      case "type": {
        const text = String(input.text ?? "");
        const clear = input.clear === true;
        if (locator !== undefined || selector !== undefined)
          await pointOf(tab, locator, selector, timeoutMs);
        const focused = await callPage<{ missing?: boolean; empty?: boolean }>(tab, "focusField", [
          locator ?? null,
          selector ?? null,
          clear,
        ]);
        if (focused.missing) throw new McpToolError(`Nothing matches ${locator ?? selector}.`);
        const { send } = await page(tab);
        if (text === "") {
          if (clear && !focused.empty) await press(tab, "Delete", []);
        } else {
          await send("Input.insertText", { text });
        }
        return {};
      }
      case "select": {
        await pointOf(tab, locator, selector, timeoutMs).catch((cause: unknown) => {
          // A <select> with size 0 can have no box; select still works on it.
          if (!(cause instanceof McpToolError) || !/not visible/.test(cause.message)) throw cause;
        });
        const result = await callPage<{ missing?: boolean; selected?: string[] }>(tab, "select", [
          locator ?? null,
          selector ?? null,
          input.values ?? [],
        ]);
        if (result.missing) throw new McpToolError(`Nothing matches ${locator ?? selector}.`);
        return { selected: result.selected ?? [] };
      }
      case "drag": {
        const from = await pointOf(tab, String(input.source), undefined, timeoutMs);
        const to = await pointOf(tab, String(input.target), undefined, timeoutMs);
        await drag(tab, from, to);
        return {};
      }
      case "upload":
        await upload(tab, input.paths as string[], locator, selector);
        return {};
      case "press":
        await press(tab, String(input.key), (input.modifiers as string[] | undefined) ?? []);
        return {};
      case "scroll": {
        const at =
          locator !== undefined || selector !== undefined
            ? await pointOf(tab, locator, selector, timeoutMs)
            : {
                x: Math.round(tab.size.width / (tab.snapshot.zoomFactor ?? 1) / 2),
                y: Math.round(tab.size.height / (tab.snapshot.zoomFactor ?? 1) / 2),
              };
        await mouse(tab, "mouseWheel", at.x, at.y, {
          deltaX: input.deltaX ?? 0,
          deltaY: input.deltaY ?? 0,
        });
        // The page scrolls a frame or two after the wheel event.
        await sleep(150);
        return {};
      }
    }
  }

  async function drag(
    tab: PreviewTab,
    from: { x: number; y: number },
    to: { x: number; y: number },
  ) {
    const { cdp, sessionId, send } = await page(tab);
    let data: unknown = null;
    const stop = cdp.on("Input.dragIntercepted", (params, eventSession) => {
      if (eventSession === sessionId) data = params.data;
    });
    try {
      await send("Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
      await mouse(tab, "mouseMoved", from.x, from.y);
      await mouse(tab, "mousePressed", from.x, from.y, {
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      const steps = 8;
      for (let step = 1; step <= steps; step++) {
        const x = from.x + ((to.x - from.x) * step) / steps;
        const y = from.y + ((to.y - from.y) * step) / steps;
        await mouse(tab, "mouseMoved", x, y, { button: "left", buttons: 1 });
        if (data) break;
      }
      if (data) {
        // A native HTML drag: the browser handed its data over instead of dragging.
        for (const type of ["dragEnter", "dragOver", "drop"])
          await send("Input.dispatchDragEvent", { type, x: to.x, y: to.y, data });
      }
      await mouse(tab, "mouseReleased", to.x, to.y, { button: "left", buttons: 0, clickCount: 1 });
    } finally {
      stop();
      await send("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
    }
  }

  async function upload(
    tab: PreviewTab,
    paths: string[],
    locator: string | undefined,
    selector: string | undefined,
  ) {
    for (const path of paths) {
      if (!isAbsolute(path)) throw new McpToolError(`Upload paths must be absolute: ${path}`);
      if (!existsSync(path) || !statSync(path).isFile())
        throw new McpToolError(`No file at ${path}`);
    }
    const { send } = await page(tab);
    if (locator !== undefined || selector !== undefined) {
      if (tab.dialog) throw new McpToolError("Answer the open dialog with preview_dialog first.");
      const call = `(${PAGE_LIBRARY})().first(...${JSON.stringify([locator ?? null, selector ?? null])})`;
      const result = await send("Runtime.evaluate", { expression: call, returnByValue: false });
      const object = result.result as { objectId?: string; subtype?: string } | undefined;
      if (!object?.objectId || object.subtype === "null")
        throw new McpToolError(`Nothing matches ${locator ?? selector}.`);
      const isFileInput = await send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration:
          "function () { return this.tagName === 'INPUT' && this.type === 'file'; }",
        returnByValue: true,
      });
      if ((isFileInput.result as { value?: boolean } | undefined)?.value !== true)
        throw new McpToolError(`${locator ?? selector} is not an <input type=file>.`);
      await send("DOM.setFileInputFiles", { files: paths, objectId: object.objectId });
      return;
    }
    const chooser = tab.fileChooser;
    if (!chooser)
      throw new McpToolError(
        "No file picker is open. Click the page's upload button first, or pass the <input type=file> as `locator`.",
      );
    tab.fileChooser = null;
    if (paths.length === 0) return; // Cancelled: an intercepted picker needs no answer.
    if (!chooser.multiple && paths.length > 1)
      throw new McpToolError("This file picker takes one file.");
    await send("DOM.setFileInputFiles", { files: paths, backendNodeId: chooser.backendNodeId });
  }

  async function screenshot(tab: PreviewTab, full: boolean): Promise<Buffer> {
    const { send } = await page(tab);
    const zoom = tab.snapshot.zoomFactor ?? 1;
    const width = tab.size.width / zoom;
    const height = tab.size.height / zoom;
    // The page renders at twice its CSS size; the agent's copy is CSS-sized, so its pixels are the
    // coordinates preview_act takes.
    const scale = full ? 1 : 1 / (2 * zoom);
    const result = await withTimeout(
      send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale } }),
      10_000,
      "The screenshot timed out.",
    );
    return Buffer.from(String(result.data ?? ""), "base64");
  }

  function save(name: string, data: Buffer): string {
    mkdirSync(options.artifactsDir, { recursive: true });
    const path = join(options.artifactsDir, name);
    writeFileSync(path, data);
    return path;
  }

  async function startRecording(tab: PreviewTab) {
    const existing = recordings.get(tab);
    if (existing && !existing.stopped) return existing;
    const dir = join(options.artifactsDir, `recording-${Date.now().toString(36)}`);
    mkdirSync(dir, { recursive: true });
    const recording: Recording = {
      startedAt: now(),
      dir,
      frames: 0,
      stopped: false,
      loop: Promise.resolve(),
    };
    recording.loop = (async () => {
      const { send } = await page(tab);
      const zoom = tab.snapshot.zoomFactor ?? 1;
      while (!recording.stopped && recording.frames < MAX_RECORDING_FRAMES) {
        const started = Date.now();
        try {
          const shot = await send("Page.captureScreenshot", {
            format: "jpeg",
            quality: 70,
            clip: {
              x: 0,
              y: 0,
              width: tab.size.width / zoom,
              height: tab.size.height / zoom,
              scale: 1 / zoom,
            },
          });
          recording.frames += 1;
          writeFileSync(
            join(dir, `f${String(recording.frames).padStart(5, "0")}.jpg`),
            Buffer.from(String(shot.data ?? ""), "base64"),
          );
        } catch {
          if (!previews.find(tab.threadId, tab.tabId)) break;
        }
        await sleep(Math.max(0, 1000 / RECORDING_FPS - (Date.now() - started)));
      }
    })();
    recordings.set(tab, recording);
    return recording;
  }

  async function stopRecording(tab: PreviewTab) {
    const recording = recordings.get(tab);
    if (!recording || recording.stopped)
      throw new McpToolError("This tab is not recording. Start with preview_recording_start.");
    recording.stopped = true;
    await recording.loop;
    recordings.delete(tab);
    if (recording.frames === 0) {
      rmSync(recording.dir, { recursive: true, force: true });
      throw new McpToolError("The recording caught no frames.");
    }
    const id = `preview-recording-${Date.now().toString(36)}`;
    const path = join(options.artifactsDir, `${id}.mp4`);
    try {
      await (options.encode ?? ffmpeg)(recording.dir, RECORDING_FPS, path);
    } finally {
      rmSync(recording.dir, { recursive: true, force: true });
    }
    const sizeBytes = statSync(path).size;
    if (sizeBytes > MAX_RECORDING_BYTES) {
      rmSync(path, { force: true });
      throw new McpToolError("The recording is larger than 50 MiB. Record a shorter stretch.");
    }
    return { id, tabId: tab.tabId, path, mimeType: "video/mp4", sizeBytes, createdAt: now() };
  }

  const openWorld = { openWorldHint: true } as const;
  const OpenParameters = PreviewAutomationOpenInput.mapFields(
    (fields) => ({ ...fields, target: Schema.optional(BrowserNavigationTarget.members[1]) }),
    { unsafePreserveChecks: true },
  );
  const SnapshotParameters = Schema.Struct({
    ...PreviewAutomationTabTargetInput.fields,
    includeImage: Schema.optional(
      Schema.Boolean.annotate({ description: "Default false. True only to see the page." }),
    ),
    save: Schema.optional(
      Schema.Boolean.annotate({ description: "Write PNG, return `screenshotPath`." }),
    ),
  });

  const portUrl = (target: {
    port: number;
    protocol?: "http" | "https" | undefined;
    path?: string | undefined;
  }) => {
    const path = target.path ?? "/";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") ? path : `/${path}`}`;
  };

  return [
    {
      name: "preview_dialog",
      title: "Resolve browser dialog",
      description:
        "Answer `preview_status` dialogs with `promptText` for prompts. HTTP sign-in is user-only. Dismiss it with its `authChallengeId`.",
      parameters: PreviewAutomationDialogInput,
      annotations: { ...openWorld, destructiveHint: true },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationDialogInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        if (input.authChallengeId !== undefined)
          throw new McpToolError("This browser shows no HTTP sign-in prompts to answer.");
        if (!tab.dialog) throw new McpToolError("No dialog is open in this tab.");
        const { send } = await page(tab);
        await act(tab, "dialog", () =>
          send("Page.handleJavaScriptDialog", {
            accept: input.accept,
            ...(input.promptText === undefined ? {} : { promptText: input.promptText }),
          }),
        );
        tab.dialog = null;
        return { structured: status(caller, tab) };
      },
    },
    {
      name: "preview_status",
      title: "Get preview status",
      description:
        "Report tab state: owner, dialog, URL, title, loading and viewport. No tab (`tabId:null`): try `preview_open`. `tabs`: thread tabs; `profiles`: logins. Read any tab; act on yours or unclaimed tabs without human control.",
      parameters: PreviewAutomationTabTargetInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationTabTargetInput.Type, caller) => ({
        structured: status(caller, resolveTab(caller, input.tabId, false)),
      }),
    },
    {
      name: "preview_open",
      title: "Open browser preview",
      description:
        "Open a preview tab in this thread and show it. For a dev server, pass `target` instead of `url`. `open=false` keeps it in the background. Reuses your current tab unless `tabId` or `reuseExistingTab=false` says otherwise. Parallel subagents in one session must each use `reuseExistingTab=false`, then their own returned `tabId`.",
      parameters: OpenParameters,
      annotations: { ...openWorld, destructiveHint: false },
      capability: "preview",
      handler: async (input: typeof OpenParameters.Type, caller) => {
        if (!previews.available)
          throw new McpToolError(
            "No Chrome, Chromium, Edge or Brave was found for previews. Ask the user to install one, or to set OPENSEEK_PREVIEW_BROWSER.",
          );
        const url = input.target !== undefined ? portUrl(input.target) : input.url;
        const reveal = input.open ?? input.show ?? true;
        const reuse = input.reuseExistingTab ?? true;
        const existing =
          input.tabId !== undefined
            ? resolveTab(caller, input.tabId, true)
            : reuse
              ? resolveTab(caller, undefined, false)
              : null;
        let tab: PreviewTab;
        if (existing) {
          tab = existing;
          if (url !== undefined) await previews.goTo(tab, url);
          if (reveal && tab.snapshot.reveal !== true) previews.reveal(tab, true);
        } else {
          const opened = previews.open({
            threadId: caller.threadId,
            ...(url === undefined ? {} : { url }),
            ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
            reveal,
            owner: "agent",
          });
          tab = previews.find(caller.threadId, opened.tabId)!;
        }
        current.set(caller.threadId, tab.tabId);
        await settle(tab, url === undefined ? "none" : "load");
        return { structured: status(caller, tab) };
      },
    },
    {
      name: "preview_navigate",
      title: "Navigate browser preview",
      description:
        "Navigate the chosen tab. Pass `url` for a website, or `target:{kind:'environment-port',port}` for a dev server. Exactly one of `url` and `target`.",
      parameters: PreviewAutomationNavigateInput,
      annotations: { ...openWorld, destructiveHint: false },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationNavigateInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        const url =
          input.target === undefined
            ? input.url!
            : input.target.kind === "url"
              ? input.target.url
              : portUrl(input.target);
        await act(tab, "navigate", async () => {
          await previews.goTo(tab, url);
          await settle(tab, input.readiness ?? "load", input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        });
        return { structured: status(caller, tab) };
      },
    },
    {
      name: "preview_resize",
      title: "Resize browser viewport",
      description:
        "Resize the chosen tab: {mode:'fill'}, {mode:'freeform',width,height}, or {mode:'preset',preset,orientation}. Changes CSS size only, not the user agent.",
      parameters: PreviewAutomationResizeInput,
      annotations: { ...openWorld, destructiveHint: false, idempotentHint: true },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationResizeInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        let setting: ReturnType<typeof resolvePreviewViewport>;
        try {
          setting = resolvePreviewViewport(input);
        } catch (cause) {
          throw new McpToolError(cause instanceof Error ? cause.message : String(cause));
        }
        previews.resize({ threadId: caller.threadId, tabId: tab.tabId, viewport: setting });
        return {
          structured: {
            tabId: tab.tabId,
            setting,
            viewport: { width: Math.round(tab.size.width), height: Math.round(tab.size.height) },
          },
        };
      },
    },
    {
      name: "preview_set_appearance",
      title: "Set preview appearance",
      description:
        "Set `prefers-color-scheme` for the chosen tab: 'dark', 'light', or 'system' to clear the override.",
      parameters: PreviewAutomationSetColorSchemeInput,
      annotations: { ...openWorld, destructiveHint: false, idempotentHint: true },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationSetColorSchemeInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        previews.adjust({
          threadId: caller.threadId,
          tabId: tab.tabId,
          colorScheme: input.colorScheme,
        });
        return { structured: { tabId: tab.tabId, colorScheme: input.colorScheme } };
      },
    },
    {
      name: "preview_snapshot",
      title: "Inspect browser page",
      description:
        "Use it only when the current request asks for browser work, including checking an edit in the browser. Never use it unasked to verify your own edit, or to repeat a snapshot from an earlier turn. Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames. Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `preview_evaluate` reads more. To show a screenshot when asked: `save=true`, then embed ![alt](screenshotPath).",
      parameters: SnapshotParameters,
      annotations: { ...openWorld, destructiveHint: false },
      capability: "preview",
      handler: async (input: typeof SnapshotParameters.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        await settle(tab, "none");
        const read = await callPage<{
          url: string;
          title: string;
          loading: boolean;
          visibleText: string;
          tree: string;
        }>(tab, "snapshot", [nextGeneration(tab)]);
        const png = await screenshot(tab, false);
        const size = pngSize(png);
        const nav = tab.snapshot.navStatus;
        const screenshotPath =
          input.save === true
            ? save(`preview-${Date.now().toString(36)}.png`, await screenshot(tab, true))
            : undefined;
        const structured = {
          url: read.url,
          title: read.title,
          loading: read.loading || nav._tag === "Loading",
          ...(nav._tag === "LoadFailed"
            ? { loadError: { url: nav.url, code: nav.code, description: nav.description } }
            : {}),
          visibleText: read.visibleText,
          accessibilityTree: read.tree,
          consoleEntries: tab.console.slice(-50),
          networkEntries: [...tab.network.values()].slice(-50),
          actionTimeline: tab.actions.slice(-30),
          screenshot: { mimeType: "image/png", ...size },
          ...(screenshotPath === undefined ? {} : { screenshotPath }),
        };
        return {
          structured,
          ...(input.includeImage === true
            ? {
                content: [
                  { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
                ],
              }
            : {}),
        };
      },
    },
    {
      name: "preview_act",
      title: "Act in preview page",
      description:
        "Act on the chosen tab. Target with `locator='aria-ref=<ref>'` from `preview_snapshot`; `x` and `y` go together. `timeoutMs` defaults to 15000. click: `button`, `clickCount` 1 to 3. type: literal `text`, `clear=true` replaces it. hover: shows menus or tooltips. select: `values` in one native <select>, by value or label; for a custom dropdown, click it open, then click the option. drag: `source` onto `target`. upload: absolute `paths` answer the file picker `preview_status` reports, [] cancels it, or a `locator` sets an <input type=file>. press: one `key`, such as 'Enter', with `modifiers`, to the focused element; click a field first to focus it. scroll: the tab, or one container with a locator; positive `deltaY` scrolls down, positive `deltaX` right.",
      parameters: PreviewAutomationActInput,
      annotations: { ...openWorld, destructiveHint: true },
      capability: "preview",
      handler: async (input: ActInput, caller) => {
        const { action, ...rest } = input;
        const schema = PreviewAutomationActInputs[action];
        // The flat schema offers modifiers to every action; decoding would silently drop them.
        if (rest.modifiers !== undefined && !("modifiers" in schema.fields))
          throw new McpToolError(`${action} does not take modifiers; only press does.`);
        let decoded: Record<string, unknown>;
        try {
          decoded = Schema.decodeUnknownSync(schema as never)(rest) as Record<string, unknown>;
        } catch (cause) {
          throw new McpToolError(cause instanceof Error ? cause.message : String(cause));
        }
        const tab = resolveTab(caller, rest.tabId, true);
        await settle(tab, "none");
        const result = await act(tab, action, () => runAction(tab, action, decoded));
        return { structured: result };
      },
    },
    {
      name: "preview_evaluate",
      title: "Evaluate JavaScript in preview",
      description:
        "Run JavaScript in the page. It can change page state. Returns `{value}`, up to 64 KB. Needs your tab, or an unclaimed one. To read a tab the user drives, use `preview_snapshot`. Page tools write only on user request. Show results with `html_render`, never page tools.",
      parameters: PreviewAutomationEvaluateInput,
      annotations: { ...openWorld, destructiveHint: true },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationEvaluateInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        await settle(tab, "none");
        if (tab.dialog)
          throw new McpToolError(
            `A ${tab.dialog.type} dialog is open. Answer it with preview_dialog first.`,
          );
        const { send } = await page(tab);
        const result = await act(tab, "evaluate", () =>
          withTimeout(
            send("Runtime.evaluate", {
              expression: input.expression,
              awaitPromise: input.awaitPromise ?? true,
              returnByValue: true,
              userGesture: true,
              replMode: true,
            }),
            30_000,
            "The expression ran longer than 30 s.",
          ),
        );
        const details = result.exceptionDetails as
          | { exception?: { description?: string }; text?: string }
          | undefined;
        if (details)
          throw new McpToolError(
            cleanError(details.exception?.description ?? details.text ?? "The expression threw."),
          );
        const value = (result.result as { value?: unknown } | undefined)?.value ?? null;
        const text = JSON.stringify(value) ?? "null";
        if (Buffer.byteLength(text) > MAX_EVALUATE_BYTES)
          throw new McpToolError(
            "The value is larger than 64 KB. Return less, such as a slice or a count.",
          );
        return { structured: { value } };
      },
    },
    {
      name: "preview_wait_for",
      title: "Wait for preview page condition",
      description:
        "Wait until all given locator, selector, text, and URL conditions match in the chosen tab.",
      parameters: PreviewAutomationWaitForInput,
      annotations: {
        ...openWorld,
        destructiveHint: false,
        readOnlyHint: true,
        idempotentHint: true,
      },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationWaitForInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const deadline = Date.now() + timeoutMs;
        const condition = {
          locator: input.locator ?? null,
          selector: input.selector ?? null,
          text: input.text ?? null,
          urlIncludes: input.urlIncludes ?? null,
        };
        for (;;) {
          // Between pages the library is gone for a moment; that is not an answer.
          const met =
            tab.snapshot.navStatus._tag === "Loading" && input.urlIncludes === undefined
              ? false
              : await callPage<boolean>(tab, "check", [condition]).catch((cause: unknown) => {
                  if (cause instanceof McpToolError && /ref /.test(cause.message)) throw cause;
                  return false;
                });
          if (met) return { structured: {} };
          if (Date.now() > deadline)
            throw new McpToolError(`The page did not match within ${timeoutMs} ms.`);
          await sleep(150);
        }
      },
    },
    {
      name: "preview_recording_start",
      title: "Start browser recording",
      description: "Start recording the chosen tab.",
      parameters: PreviewAutomationTabTargetInput,
      annotations: { ...openWorld, destructiveHint: false },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationTabTargetInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        await settle(tab, "none");
        const recording = await startRecording(tab);
        return {
          structured: {
            tabId: tab.tabId,
            recording: true,
            startedAt: recording.startedAt,
            maxSizeBytes: MAX_RECORDING_BYTES,
          },
        };
      },
    },
    {
      name: "preview_recording_stop",
      title: "Stop browser recording",
      description:
        "Stop recording the chosen tab. Returns a local path to the recording file (max 50 MiB).",
      parameters: PreviewAutomationTabTargetInput,
      annotations: { ...openWorld, destructiveHint: false },
      capability: "preview",
      handler: async (input: typeof PreviewAutomationTabTargetInput.Type, caller) => {
        const tab = resolveTab(caller, input.tabId, true);
        return { structured: await stopRecording(tab) };
      },
    },
  ] as McpToolDefinition[];
}
