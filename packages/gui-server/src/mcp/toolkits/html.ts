// html_preview and html_render (upstream apps/server/src/mcp/toolkits/html @962ed9cb). html_render
// stores the page as a thread attachment and returns upstream's `{ htmlRender: { attachmentId,
// title, height, heights? } }`, which the timeline reads from the tool row's output and shows in a
// sandboxed frame; html_preview returns a screenshot so the agent can check a page first.
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MEASURE_FONTS,
  HTML_RENDER_MEASURE_WIDTHS,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
  HTML_RENDER_TOOL_NAME,
  type HtmlRenderReference,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
} from "@openseek-gui/shared/htmlRender";
import { T3_CODE_DARK_THEME_COLORS, T3_CODE_LIGHT_THEME_COLORS } from "@openseek-gui/shared/themePalettes";
import * as Schema from "effect/Schema";

import { type McpCaller, type McpToolDefinition, McpToolError } from "../server.ts";
import { type CallerLookup, defineTool, hints } from "./common.ts";
import {
  type HtmlBrowser,
  headlessHtmlBrowser,
  inlineLocalImages,
  readPageFile,
  rejectViewportHeight,
} from "./htmlRenderer.ts";

/** The palette a viewer of the thread reported (preview subscribeHtmlPreviewTheme). */
export interface HtmlViewerTheme {
  readonly appearance: "dark" | "light";
  readonly colors: Readonly<Record<string, string>>;
}

export interface HtmlToolsDeps {
  /** The calling thread's modes: only full-access threads may pass a path or local images. */
  readonly caller: CallerLookup;
  /** Stores a page for a thread; returns its attachment id, ending in `-html` (AttachmentStore.persistHtml). */
  readonly saveHtml: (threadId: string, html: string) => string;
  /** The Chromium-family browser to load pages in, or null (findPreviewBrowser). */
  readonly browserExecutable: () => string | null;
  /** The latest palette a viewer of the thread reported, if any. */
  readonly viewerTheme?: (threadId: string) => HtmlViewerTheme | undefined;
  /** Paths the server keeps for itself, never read for a caller. */
  readonly isInternalPath?: (path: string) => boolean;
  /** Replaces the headless browser (tests). */
  readonly browser?: HtmlBrowser;
}

const Html = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000)).annotate({
  description: "Inline HTML.",
});

const HtmlPath = Schema.String.annotate({
  description: "Absolute .html file path.",
});

const PAGE_RULES =
  "Self-contained: inline <style> and <script>. Local images as absolute paths are inlined. Remote URLs load as-is.";

const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1_600;

const MEASURE_FRAGMENT = htmlRenderThemeFragment(
  htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
);

const HtmlPreviewParameters = Schema.Struct({
  path: Schema.optional(HtmlPath),
  html: Schema.optional(Html),
  width: Schema.optional(
    Schema.Int.annotate({
      description: `CSS pixels, 240 to 1600. Default ${HTML_RENDER_COLUMN_WIDTH}. Use about 390 for phones.`,
    }),
  ),
  appearance: Schema.optional(
    Schema.Literals(["dark", "light"]).annotate({
      description: "Override viewer mode.",
    }),
  ),
});

const HtmlRenderParameters = Schema.Struct({
  path: Schema.optional(HtmlPath),
  html: Schema.optional(Html),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH)),
  height: Schema.Int.annotate({
    description: `Frame height in CSS pixels, ${HTML_RENDER_MIN_HEIGHT} to ${HTML_RENDER_MAX_HEIGHT}. Use the contentHeight from html_preview.`,
  }),
});

export function htmlTools(deps: HtmlToolsDeps): McpToolDefinition[] {
  const browser = deps.browser ?? headlessHtmlBrowser(deps.browserExecutable);

  // The server reads the file, and each local image the page names, for the caller, so only a
  // thread that reads files without asking may pass a path or name a local image; a supervised
  // thread passes the HTML and image data its provider already let it read.
  const pageSource = (input: { readonly html?: string | undefined; readonly path?: string | undefined }, caller: McpCaller) => {
    const localImages = deps.caller(caller.threadId)?.runtimeMode === "full-access";
    if (input.html !== undefined && input.path === undefined) return { html: input.html, localImages };
    if (input.path === undefined || input.html !== undefined)
      throw new McpToolError("Pass exactly one of html or path.");
    if (!localImages)
      throw new McpToolError("Pass html instead of path: only full-access threads may pass a path.");
    return { html: readPageFile(input.path, deps.isInternalPath), localImages };
  };

  // The bootstrap goes in first so its head scan never runs over inlined image data.
  const inline = (html: string, localImages: boolean) =>
    inlineLocalImages(injectHtmlRenderBootstrap(html), localImages);

  const measure = async (html: string) => {
    try {
      return await browser.measure({ html, widths: HTML_RENDER_MEASURE_WIDTHS, urlFragment: MEASURE_FRAGMENT });
    } catch {
      // A page that cannot be measured is still shown, at the height the agent gave.
      return undefined;
    }
  };

  return [
    defineTool({
      name: "html_preview",
      title: "Preview HTML",
      description: `Check HTML before html_render. Returns PNG, contentHeight, and console output. ${PAGE_RULES} Theme and layout rules are in html_render.`,
      parameters: HtmlPreviewParameters,
      annotations: hints({ readOnly: true, destructive: false, idempotent: true, openWorld: true }),
      capability: "orchestration",
      handler: async (input, caller) => {
        const source = pageSource(input, caller);
        const width = Math.min(
          MAX_PREVIEW_WIDTH,
          Math.max(MIN_PREVIEW_WIDTH, Math.round(input.width ?? HTML_RENDER_COLUMN_WIDTH)),
        );
        const viewerTheme = deps.viewerTheme?.(caller.threadId);
        const appearance = input.appearance ?? viewerTheme?.appearance ?? "dark";
        rejectViewportHeight(source.html);
        const inlined = inline(source.html, source.localImages);
        const baseTheme = htmlRenderTheme(
          appearance === "light" ? T3_CODE_LIGHT_THEME_COLORS : T3_CODE_DARK_THEME_COLORS,
          appearance,
          HTML_RENDER_MEASURE_FONTS,
        );
        const theme =
          viewerTheme?.appearance === appearance
            ? {
                appearance,
                variables: Object.fromEntries(
                  Object.entries(baseTheme.variables).map(([key, value]) => [
                    key,
                    key === "--radius" || key.startsWith("--font-") ? value : (viewerTheme.colors[key] ?? value),
                  ]),
                ),
              }
            : baseTheme;
        const shot = await browser.capture({
          html: inlined.html,
          width,
          urlFragment: htmlRenderThemeFragment(theme),
          appearance,
        });
        // As upstream's image tools: the PNG goes as image content, its size in the metadata.
        return {
          structured: {
            width,
            contentHeight: shot.contentHeight,
            capturedHeight: shot.capturedHeight,
            consoleMessages: shot.consoleMessages,
            ...(inlined.missing.length === 0 ? {} : { missingImages: inlined.missing }),
            screenshot: { mimeType: "image/png", width, height: shot.capturedHeight },
          },
          content: [{ type: "image", data: shot.png, mimeType: "image/png" }],
        };
      },
    }),
    // This affects only the caller's thread, not its workspace, so read-only sandboxes and plan mode may use it.
    defineTool({
      name: HTML_RENDER_TOOL_NAME,
      title: "Render HTML",
      description: `Show a finished HTML page (chart, diagram, mockup) inline in this thread, above your final reply. Do not announce or restate the page. Frame fits height to ${HTML_RENDER_MAX_FIT_HEIGHT}px. On mobile, content past the given height scrolls. ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}`,
      parameters: HtmlRenderParameters,
      annotations: hints({ readOnly: true, destructive: false, idempotent: false, openWorld: true }),
      capability: "orchestration",
      handler: async (input, caller) => {
        const source = pageSource(input, caller);
        rejectViewportHeight(source.html);
        const inlined = inline(source.html, source.localImages);
        if (inlined.missing.length > 0)
          throw new McpToolError(
            `These local images could not be read: ${inlined.missing.join(", ")}. Use absolute paths to existing image files, or remove them.`,
          );
        let attachmentId: string;
        try {
          attachmentId = deps.saveHtml(caller.threadId, inlined.html);
        } catch {
          throw new McpToolError("The HTML render could not be saved.");
        }
        const heights = await measure(inlined.html);
        const htmlRender: HtmlRenderReference = {
          attachmentId,
          title: input.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
          height: clampHtmlRenderHeight(input.height),
          ...(heights === undefined ? {} : { heights }),
        };
        return {
          structured: {
            htmlRender,
            message:
              "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
          },
        };
      },
    }),
  ];
}
