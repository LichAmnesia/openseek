// The work behind html_preview and html_render (upstream apps/server/src/htmlRender/HtmlRender.ts and
// headlessChrome.ts @962ed9cb): read a page file, refuse viewport-height units, inline local images,
// and load the page in a headless browser to screenshot it or measure its height at several widths.
// Upstream runs its own headless shell behind a proxy; OpenSeek launches the Chromium-family browser
// its previews use (preview/cdp.ts), in a throwaway profile, and serves the page itself.
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, constants as fsConstants, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { safeDecodeURIComponent } from "@openseek-gui/shared/markdownLinks";
import { isNetworkPath } from "@openseek-gui/shared/path";

import { type LaunchedBrowser, launchPreviewBrowser } from "../../preview/cdp.ts";
import { McpToolError } from "../server.ts";

const MIB = 1024 * 1024;
export const MAX_IMAGE_BYTES = 10 * MIB;
export const MAX_PAGE_BYTES = 25 * MIB;
const HTML_FILE_EXTENSION = /\.html?$/i;
// Like the image check, judge the bytes: a renamed .env or key does not start like a page.
const HTML_DOCUMENT_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;
const formatMib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

// --- page files -------------------------------------------------------------------------------

const unreadable = (path: string) =>
  new McpToolError(
    `${path} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`,
  );

/** Reads an .html page the caller named; refuses links, other files and oversized pages. */
export function readPageFile(filePath: string, isInternalPath: (path: string) => boolean = () => false): string {
  if (!isAbsolute(filePath) || isNetworkPath(filePath)) throw unreadable(filePath);
  let realPath: string;
  try {
    realPath = realpathSync(filePath);
  } catch {
    throw unreadable(filePath);
  }
  if (!HTML_FILE_EXTENSION.test(realPath) || isInternalPath(realPath)) throw unreadable(filePath);
  let fd: number;
  try {
    // Open without following links, so a link swapped in after the check is refused.
    fd = openSync(realPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw unreadable(filePath);
  }
  try {
    const info = fstatSync(fd);
    // The caller may be sandboxed: a second hard link could give any file an .html name.
    if (!info.isFile() || info.nlink !== 1) throw unreadable(filePath);
    if (info.size > MAX_PAGE_BYTES)
      throw new McpToolError(
        `${filePath} is ${formatMib(info.size)}; a page must be at most ${formatMib(MAX_PAGE_BYTES)}.`,
      );
    const buffer = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    const html = buffer.toString("utf8", 0, filled);
    if (!HTML_DOCUMENT_START.test(html)) throw unreadable(filePath);
    return html;
  } finally {
    closeSync(fd);
  }
}

// --- viewport-height units --------------------------------------------------------------------

// Check stylesheets, style attributes, and scripts (which may write either); skip comments whole.
const HTML_CSS_SOURCE =
  /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z]((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)/gi;
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/\\-])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|(${VIEWPORT_HEIGHT_UNIT.source})`,
  "gi",
);

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

const findViewportHeight = (source: string, pattern: RegExp) => {
  for (const [, ...captures] of source.matchAll(pattern)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

/** The frame grows to fit the page, so a height that follows the viewport never settles. */
export function rejectViewportHeight(html: string): void {
  for (const [, scriptTag, script, sheet, tag] of html.matchAll(HTML_CSS_SOURCE)) {
    const found =
      script !== undefined
        ? (findViewportHeight(scriptTag ?? "", TAG_STYLE) ?? findViewportHeight(script, SCRIPT_STYLE))
        : tag !== undefined
          ? findViewportHeight(tag, TAG_STYLE)
          : findInCss(sheet ?? "");
    if (found !== undefined)
      throw new McpToolError(
        `The page uses a viewport height unit (${found}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`,
      );
  }
}

// --- local images -----------------------------------------------------------------------------

const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:/(?!/)|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\s"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
const HTML_COMMENT_CONTEXT = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END}[\s\S]*?(?:</\1(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}`,
  "gi",
);

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Character references in an attribute value (upstream uses the full entity table). */
function decodeHtmlAttribute(value: string): string {
  return value.replace(/&(?:([a-z][a-z\d]*);|#(?:(\d+)|x([a-f\d]+));?)/gi, (reference, name?: string, decimal?: string, hex?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? reference;
    const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return "�";
    return String.fromCodePoint(codePoint);
  });
}

interface ImageReference {
  readonly start: number;
  readonly end: number;
  readonly path: string;
}

// A path in text content between tags is visible text, never an image reference.
export function findLocalImages(html: string): ImageReference[] {
  const contexts = html.matchAll(HTML_COMMENT_CONTEXT);
  let context = contexts.next().value;
  return Array.from(
    html
      .replace(HTML_COMMENT_CONTEXT, (source) =>
        source.startsWith("<!--") ? source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length)) : source,
      )
      .matchAll(LOCAL_IMAGE_PATTERN),
  ).flatMap((match) => {
    const span = match.indices?.[2] ?? match.indices?.[3];
    if (!span) return [];
    const [start, end] = span;
    const rawPath = html.slice(start, end);
    while (context && context.index + context[0].length <= start) context = contexts.next().value;
    if (!context || start < context.index) return [];
    const [source, rawText] = context;
    const path =
      !rawText && /^<(?!plaintext(?=[\s/>]))[a-z]/i.test(source) && end <= context.index + source.length
        ? decodeHtmlAttribute(rawPath)
        : rawPath;
    return path !== rawPath && isNetworkPath(path) ? [] : [{ start, end, path }];
  });
}

const filePathFor = (reference: string) =>
  /^[a-z]:/i.test(reference) ? reference.replaceAll("\\\\", "\\") : reference;

const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  const decoded = safeDecodeURIComponent(literal);
  return decoded !== literal && !decoded.includes("\0") && !isNetworkPath(decoded) ? [literal, decoded] : [literal];
};

const dataUriPrefix = (path: string) =>
  `data:${IMAGE_MIME_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"};base64,`;

const after = (text: string, token: string, from: number) => {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
};

const afterDoctype = (text: string, from: number) => {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
};

const hasSvgRoot = (text: string) => {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
};

// Validate bytes, not filenames, so renamed files or symlinks cannot inline secrets.
const isImageBytes = (bytes: Uint8Array) => {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
};

const pageTooLarge = (bytes: number) =>
  new McpToolError(
    `With its images inlined the page is ${formatMib(bytes)}; the limit is ${formatMib(MAX_PAGE_BYTES)}. Use smaller images.`,
  );
const imageTooLarge = (path: string, bytes: number) =>
  new McpToolError(
    `${path} is ${formatMib(bytes)}; each local image must be at most ${formatMib(MAX_IMAGE_BYTES)}.`,
  );

/**
 * Replaces absolute local image paths with data: URIs. `localImages` says whether the caller may
 * have local files read for it; `missing` lists the images that could not be read.
 */
export function inlineLocalImages(html: string, localImages: boolean): { html: string; missing: string[] } {
  const references = findLocalImages(html);
  if (!localImages && references.length > 0) {
    const paths = [...new Set(references.map((reference) => reference.path))];
    throw new McpToolError(
      `Embed these images as data: URIs instead of local paths: ${paths.join(", ")}. Only full-access threads may pass a local image path.`,
    );
  }
  const files = [...new Set(references.map((reference) => reference.path))].map((path) => {
    for (const candidate of filePathCandidatesFor(path)) {
      try {
        const info = statSync(candidate);
        if (info.isFile()) return { path, filePath: candidate, size: info.size };
      } catch {}
    }
    return { path, filePath: undefined, size: undefined };
  });
  const oversized = files.find((file) => file.size !== undefined && file.size > MAX_IMAGE_BYTES);
  if (oversized?.size !== undefined) throw imageTooLarge(oversized.path, oversized.size);
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const pageBytes = references.reduce((total, reference) => {
    const size = sizes.get(reference.path);
    return size === undefined
      ? total
      : total +
          dataUriPrefix(reference.path).length +
          Math.ceil(size / 3) * 4 -
          Buffer.byteLength(html.slice(reference.start, reference.end));
  }, Buffer.byteLength(html));
  if (pageBytes > MAX_PAGE_BYTES) throw pageTooLarge(pageBytes);
  let readBytes = 0;
  const dataUris = new Map<string, string>();
  for (const file of files) {
    if (file.filePath === undefined) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.filePath);
    } catch {
      continue;
    }
    if (!isImageBytes(bytes)) continue;
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw imageTooLarge(file.path, bytes.byteLength);
    readBytes += Math.ceil(bytes.byteLength / 3) * 4;
    if (readBytes > MAX_PAGE_BYTES) throw pageTooLarge(readBytes);
    dataUris.set(file.path, dataUriPrefix(file.path) + bytes.toString("base64"));
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    const dataUri = dataUris.get(reference.path);
    if (dataUri === undefined) continue;
    parts.push(html.slice(cursor, reference.start), dataUri);
    cursor = reference.end;
  }
  parts.push(html.slice(cursor));
  const inlined = parts.join("");
  const inlinedBytes = Buffer.byteLength(inlined);
  if (inlinedBytes > MAX_PAGE_BYTES) throw pageTooLarge(inlinedBytes);
  return { html: inlined, missing: files.filter((file) => !dataUris.has(file.path)).map((file) => file.path) };
}

// --- headless browser -------------------------------------------------------------------------

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

export interface HtmlCapture {
  readonly png: string;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<ConsoleMessage>;
}

/** Loads pages in a headless browser: a screenshot for html_preview, heights for html_render. */
export interface HtmlBrowser {
  capture(input: {
    readonly html: string;
    readonly width: number;
    readonly urlFragment: string;
    readonly appearance: "light" | "dark";
  }): Promise<HtmlCapture>;
  measure(input: {
    readonly html: string;
    readonly widths: ReadonlyArray<number>;
    readonly urlFragment: string;
  }): Promise<Array<readonly [number, number]>>;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
const CAPTURE_TIMEOUT_MS = 20_000;
const MEASURE_TIMEOUT_MS = 6_000;
const MEASURE_CONCURRENCY = 3;
const MAX_CONCURRENT_BROWSERS = 2;
// Chrome blocks file access; images arrive inlined. A .localhost origin is a secure context.
const PAGE_ORIGIN = "http://openseek-page.localhost";
const PAGE_URL = `${PAGE_ORIGIN}/page.html`;

const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
const MEASURE_EXPRESSION =
  "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

const clipConsoleText = (text: string) => {
  if (text.length <= MAX_CONSOLE_TEXT_CHARS) return text;
  const last = text.charCodeAt(MAX_CONSOLE_TEXT_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_CONSOLE_TEXT_CHARS - 1 : MAX_CONSOLE_TEXT_CHARS;
  return `${text.slice(0, end)}…`;
};

type RemoteObject = { type?: string; value?: unknown; description?: string };
const remoteObjectText = (value: RemoteObject) =>
  typeof value.value === "string"
    ? value.value
    : (value.description ?? (value.value === undefined ? String(value.type) : String(value.value)));

function consoleMessageFromEvent(method: string, params: Record<string, unknown>): ConsoleMessage | undefined {
  if (method === "Runtime.consoleAPICalled") {
    const level = CONSOLE_LEVELS[String(params.type)];
    const args = Array.isArray(params.args) ? (params.args as RemoteObject[]) : [];
    return level ? { level, text: args.map(remoteObjectText).join(" ") } : undefined;
  }
  if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails as { text?: string; exception?: RemoteObject } | undefined;
    return details ? { level: "error", text: details.exception?.description ?? String(details.text) } : undefined;
  }
  if (method === "Log.entryAdded") {
    const entry = params.entry as { level?: string; text?: string; url?: string } | undefined;
    return entry && (entry.level === "error" || entry.level === "warning")
      ? { level: entry.level, text: entry.url ? `${entry.text} ${entry.url}` : String(entry.text) }
      : undefined;
  }
  return undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new McpToolError(`HTML preview failed: ${reason}.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A small counting lock, so at most a few headless browsers run at once. */
function semaphore(permits: number) {
  let free = permits;
  const waiting: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

async function withBrowser<T>(executable: string, run: (browser: LaunchedBrowser) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "openseek-html-preview-"));
  let browser: LaunchedBrowser | undefined;
  try {
    try {
      browser = await launchPreviewBrowser(executable, directory);
    } catch (cause) {
      throw new McpToolError(`HTML preview failed: the browser did not start (${(cause as Error).message}).`);
    }
    return await run(browser);
  } finally {
    browser?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function openPage(browser: LaunchedBrowser, contextId: string, width: number, appearance: "light" | "dark") {
  const { cdp } = browser;
  const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank", browserContextId: contextId })) as {
    targetId: string;
  };
  const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
  const consoleMessages: ConsoleMessage[] = [];
  let omitted = 0;
  let body = "";
  let loaded: (() => void) | undefined;
  const offs = [
    ...["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded"].map((method) =>
      cdp.on(method, (params, from) => {
        if (from !== sessionId) return;
        const message = consoleMessageFromEvent(method, params);
        if (!message) return;
        if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) omitted += 1;
        else consoleMessages.push({ level: message.level, text: clipConsoleText(message.text) });
      }),
    ),
    cdp.on("Page.loadEventFired", (_params, from) => {
      if (from === sessionId) loaded?.();
    }),
    cdp.on("Fetch.requestPaused", (params, from) => {
      if (from !== sessionId) return;
      const requestId = String(params.requestId);
      const url = String((params.request as { url?: unknown } | undefined)?.url ?? "");
      const reply = url.split("#")[0] === PAGE_URL
        ? cdp.send(
            "Fetch.fulfillRequest",
            {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
              body,
            },
            sessionId,
          )
        : url.startsWith(`${PAGE_ORIGIN}/`) || params.frameId === targetId
          ? // The page has no other files, and the main frame stays on it.
            cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId)
          : cdp.send("Fetch.continueRequest", { requestId }, sessionId);
      reply.catch(() => undefined);
    }),
  ];
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Log.enable", {}, sessionId);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: appearance }] }, sessionId);
  // Previews have no use for WebRTC, whose ICE servers can reach outside the page.
  await cdp.send(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;", runImmediately: true },
    sessionId,
  );
  await cdp.send(
    "Fetch.enable",
    { patterns: [{ urlPattern: `${PAGE_ORIGIN}/*` }, { urlPattern: "*", resourceType: "Document" }] },
    sessionId,
  );
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height: VIEWPORT_HEIGHT, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );

  const load = async (html: string, urlFragment: string): Promise<number> => {
    body = Buffer.from(html, "utf8").toString("base64");
    const done = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const navigation = (await cdp.send("Page.navigate", { url: `${PAGE_URL}${urlFragment}` }, sessionId)) as {
      errorText?: string;
    };
    if (navigation.errorText) throw new McpToolError("HTML preview failed: the page could not be opened.");
    await done;
    await cdp.send("Runtime.evaluate", { expression: SETTLE_EXPRESSION, awaitPromise: true }, sessionId);
    const measured = (await cdp.send(
      "Runtime.evaluate",
      { expression: MEASURE_EXPRESSION, returnByValue: true },
      sessionId,
    )) as { result?: { value?: unknown } };
    const value = Number(measured.result?.value);
    return Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;
  };
  const screenshot = async (height: number) =>
    String(
      (
        (await cdp.send(
          "Page.captureScreenshot",
          { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } },
          sessionId,
        )) as { data?: unknown }
      ).data ?? "",
    );
  const messages = (): ConsoleMessage[] =>
    omitted === 0
      ? [...consoleMessages]
      : [...consoleMessages, { level: "warning", text: `${omitted} more console messages were omitted.` }];
  const close = async () => {
    for (const off of offs) off();
    await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
  };
  return { load, screenshot, messages, close };
}

/** The headless browser behind the HTML tools; `executable` finds a Chromium-family browser or null. */
export function headlessHtmlBrowser(executable: () => string | null): HtmlBrowser {
  const browsers = semaphore(MAX_CONCURRENT_BROWSERS);
  const requireExecutable = () => {
    const found = executable();
    if (found === null)
      throw new McpToolError(
        "HTML preview needs a Chromium-family browser (Chrome, Chromium, Edge or Brave) on the OpenSeek server. Install one, or set OPENSEEK_PREVIEW_BROWSER to its executable.",
      );
    return found;
  };
  const context = async (browser: LaunchedBrowser) =>
    String(((await browser.cdp.send("Target.createBrowserContext", {})) as { browserContextId: string }).browserContextId);
  return {
    capture: (input) => {
      const found = requireExecutable();
      return browsers(() =>
        withBrowser(found, (browser) =>
          withTimeout(
            (async () => {
              const page = await openPage(browser, await context(browser), input.width, input.appearance);
              try {
                const contentHeight = await page.load(input.html, input.urlFragment);
                const capturedHeight = Math.max(1, Math.min(contentHeight, MAX_CAPTURE_HEIGHT));
                return {
                  png: await page.screenshot(capturedHeight),
                  contentHeight,
                  capturedHeight,
                  consoleMessages: page.messages(),
                };
              } finally {
                await page.close();
              }
            })(),
            CAPTURE_TIMEOUT_MS,
            `the page did not finish loading within ${CAPTURE_TIMEOUT_MS / 1000} seconds`,
          ),
        ),
      );
    },
    measure: (input) => {
      const found = requireExecutable();
      return browsers(() =>
        withBrowser(found, (browser) =>
          withTimeout(
            (async () => {
              const contextId = await context(browser);
              const heights: Array<readonly [number, number]> = [];
              const queue = [...input.widths];
              // Fresh load per width, since pages may lay out only at load.
              const worker = async () => {
                for (let width = queue.shift(); width !== undefined; width = queue.shift()) {
                  const page = await openPage(browser, contextId, width, "dark");
                  try {
                    heights.push([width, await page.load(input.html, input.urlFragment)]);
                  } finally {
                    await page.close();
                  }
                }
              };
              await Promise.all(Array.from({ length: MEASURE_CONCURRENCY }, worker));
              return heights.sort(([left], [right]) => left - right);
            })(),
            MEASURE_TIMEOUT_MS,
            `measuring took longer than ${MEASURE_TIMEOUT_MS / 1000} seconds`,
          ),
        ),
      );
    },
  };
}
