import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { htmlRenderFromToolItem } from "@openseek-gui/shared/toolOutput";

import type { CallerModes } from "../../src/mcp/toolkits/common.ts";
import { htmlTools } from "../../src/mcp/toolkits/html.ts";
import {
  findLocalImages,
  headlessHtmlBrowser,
  type HtmlBrowser,
  inlineLocalImages,
} from "../../src/mcp/toolkits/htmlRenderer.ts";
import { findPreviewBrowser } from "../../src/preview/cdp.ts";
import { callerAs, toolClient } from "./toolkitHarness.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-html-tools-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function setup(options: { modes?: Partial<CallerModes>; browser?: HtmlBrowser } = {}) {
  const saved = new Map<string, { threadId: string; html: string }>();
  const captures: Array<Parameters<HtmlBrowser["capture"]>[0]> = [];
  const browser: HtmlBrowser = options.browser ?? {
    capture: async (input) => {
      captures.push(input);
      return {
        png: PNG.toString("base64"),
        contentHeight: 420,
        capturedHeight: 420,
        consoleMessages: [{ level: "log", text: "hi" }],
      };
    },
    measure: async ({ widths }) => widths.map((width) => [width, 1000 - width / 10] as const),
  };
  const client = toolClient(
    htmlTools({
      caller: callerAs(options.modes),
      saveHtml: (threadId, html) => {
        const id = `${threadId}-${saved.size + 1}-html`;
        saved.set(id, { threadId, html });
        return id;
      },
      browserExecutable: () => null,
      viewerTheme: () => ({ appearance: "light", colors: { "--background": "#fafafa" } }),
      browser,
    }),
    { threadId: "thread-html" },
  );
  return { client, saved, captures };
}

describe("html_render", () => {
  test("stores the page and returns upstream's htmlRender reference, which the timeline reads", async () => {
    const { client, saved } = setup();
    const result = await client.call("html_render", {
      html: "<!doctype html><html><head></head><body><h1>Chart</h1></body></html>",
      title: "  Revenue  ",
      height: 5000,
    });
    expect(result.isError).toBe(false);
    const reference = (result.structuredContent as { htmlRender: Record<string, unknown> }).htmlRender;
    expect(reference).toMatchObject({ attachmentId: "thread-html-1-html", title: "Revenue", height: 2000 });
    expect((reference.heights as unknown[]).length).toBe(9);
    const page = saved.get("thread-html-1-html");
    expect(page?.threadId).toBe("thread-html");
    // The frame's bootstrap goes in the stored page, as upstream publishes it.
    expect(page?.html).toContain("<h1>Chart</h1>");
    expect(page?.html.length).toBeGreaterThan(80);
    // The GUI finds the render in the row's output once it knows OpenSeek's server name.
    const output = result.content[0]?.text;
    expect(htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output })).toMatchObject({
      attachmentId: "thread-html-1-html",
      title: "Revenue",
    });
  });

  test("refuses viewport height units, a missing image, and a path from a supervised thread", async () => {
    const { client } = setup();
    expect(
      await client.errorText("html_render", { html: "<div style='height:100vh'></div>", title: "x", height: 100 }),
    ).toContain("viewport height unit (100vh)");
    expect(
      await client.errorText("html_render", { html: '<img src="/nope/missing.png">', title: "x", height: 100 }),
    ).toContain("could not be read: /nope/missing.png");
    expect(await client.errorText("html_render", { title: "x", height: 100 })).toBe(
      "Pass exactly one of html or path.",
    );
    const supervised = setup({ modes: { runtimeMode: "approval-required" } }).client;
    expect(
      await supervised.errorText("html_render", { path: join(dir, "page.html"), title: "x", height: 100 }),
    ).toContain("only full-access threads may pass a path");
    expect(
      await supervised.errorText("html_render", { html: '<img src="/tmp/a.png">', title: "x", height: 100 }),
    ).toContain("Only full-access threads may pass a local image path");
  });

  test("reads a page file and inlines its local images", async () => {
    const image = join(dir, "dot.png");
    writeFileSync(image, PNG);
    const page = join(dir, "page.html");
    writeFileSync(page, `<!doctype html><html><body><img src="${image}"><p>${image}</p></body></html>`);
    const { client, saved } = setup();
    const result = await client.call("html_render", { path: page, title: "Dot", height: 120 });
    expect(result.isError).toBe(false);
    const stored = saved.get("thread-html-1-html")?.html ?? "";
    expect(stored).toContain(`src="data:image/png;base64,${PNG.toString("base64")}"`);
    // Text that names the path stays text.
    expect(stored).toContain(`<p>${image}</p>`);

    const linked = join(dir, "linked.html");
    linkSync(page, linked);
    expect(await client.errorText("html_render", { path: linked, title: "x", height: 100 })).toContain(
      "is not a readable HTML document",
    );
  });

  test("a page that cannot be measured is still stored, without heights", async () => {
    const { client } = setup({
      browser: {
        capture: async () => {
          throw new Error("unused");
        },
        measure: async () => {
          throw new Error("no browser");
        },
      },
    });
    const result = await client.call("html_render", { html: "<p>x</p>", title: "x", height: 90 });
    expect(result.isError).toBe(false);
    expect((result.structuredContent as { htmlRender: object }).htmlRender).not.toHaveProperty("heights");
  });
});

describe("html_preview", () => {
  test("returns the PNG as image content and its size in the metadata", async () => {
    const { client, captures } = setup();
    const result = await client.call("html_preview", { html: "<p>hello</p>", width: 5000 });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      width: 1600,
      contentHeight: 420,
      capturedHeight: 420,
      consoleMessages: [{ level: "log", text: "hi" }],
      screenshot: { mimeType: "image/png", width: 1600, height: 420 },
    });
    expect(result.content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
    // The viewer's light palette applies when it matches the appearance.
    expect(captures[0]?.appearance).toBe("light");
    expect(decodeURIComponent(captures[0]?.urlFragment ?? "")).toContain("#fafafa");
  });

  test("reports images it could not inline instead of failing", async () => {
    const { client } = setup();
    const result = await client.call("html_preview", { html: '<img src="/nope/gone.png">' });
    expect(result.structuredContent?.missingImages).toEqual(["/nope/gone.png"]);
  });
});

describe("local images", () => {
  test("finds attribute and url() references, never comments or text", () => {
    const html = `<!-- <img src="/a/c.png"> --><img src="/a/b.png"><div style="background:url(/a/d.svg)"></div><p>"/a/e.png"</p>`;
    expect(findLocalImages(html).map((reference) => reference.path)).toEqual(["/a/b.png", "/a/d.svg"]);
  });

  test("refuses a file that is not an image, whatever its name", () => {
    const fake = join(dir, "secret.png");
    writeFileSync(fake, "API_KEY=1");
    expect(inlineLocalImages(`<img src="${fake}">`, true)).toEqual({
      html: `<img src="${fake}">`,
      missing: [fake],
    });
  });
});

const executable = findPreviewBrowser();
describe.skipIf(executable === null)("headless browser", () => {
  test("screenshots a page and measures its heights", async () => {
    const browser = headlessHtmlBrowser(() => executable);
    const html = `<!doctype html><html><body style="margin:0"><div style="height:300px;background:#c00"></div><script>console.log("ready")</script></body></html>`;
    const shot = await browser.capture({ html, width: 400, urlFragment: "", appearance: "dark" });
    expect(shot.contentHeight).toBe(300);
    expect(shot.capturedHeight).toBe(300);
    const png = Buffer.from(shot.png, "base64");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(400);
    expect(shot.consoleMessages).toContainEqual({ level: "log", text: "ready" });
    const heights = await browser.measure({ html, widths: [320, 640], urlFragment: "" });
    expect(heights).toEqual([
      [320, 300],
      [640, 300],
    ]);
  }, 30_000);
});

