import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findPreviewBrowser } from "../../src/preview/cdp.ts";
import { parseLsof } from "../../src/preview/localServers.ts";
import { PreviewManager, type PreviewViewer } from "../../src/preview/previewManager.ts";

const browser = findPreviewBrowser();
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) =>
    new URL(request.url).pathname === "/two"
      ? new Response("<title>Two</title><p>two</p>", { headers: { "content-type": "text/html" } })
      : new Response(
          `<title>Demo page</title><input id="q" style="position:absolute;left:0;top:0;width:200px;height:40px"><a href="/two" style="position:absolute;left:0;top:100px">next</a>`,
          { headers: { "content-type": "text/html" } },
        ),
});
const manager = new PreviewManager({ executable: () => browser, dataDir: mkdtempSync(join(tmpdir(), "preview-")) });
afterAll(() => {
  manager.shutdown();
  site.stop(true);
});

const until = async (check: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(50);
  }
};

describe("preview", () => {
  test("lsof output reads as listening sockets", () => {
    expect(parseLsof("p42\ncnode\nn127.0.0.1:5173\nn[::1]:5173\np7\ncpython\nn*:8000\n")).toEqual([
      { pid: 42, command: "node", host: "127.0.0.1", port: 5173 },
      { pid: 42, command: "node", host: "::1", port: 5173 },
      { pid: 7, command: "python", host: "*", port: 8000 },
    ]);
  });

  test("an unknown tab or a bad address is refused", () => {
    expect(() => manager.resize({ threadId: "t", tabId: "nope", viewport: { _tag: "fill" } })).toThrow("Unknown preview session");
    expect(() => manager.open({ threadId: "t", url: "javascript:alert(1)" })).toThrow();
  });

  test.skipIf(browser === null)("a tab loads a page, streams frames, takes input and navigates", async () => {
    const events: Array<{ type: string; snapshot?: { navStatus: { _tag: string; title?: string }; canGoBack: boolean } }> = [];
    const stop = manager.subscribe((event) => events.push(event as never));
    const snapshot = manager.open({ threadId: "t1", url: `http://127.0.0.1:${site.port}/` });
    expect(snapshot).toMatchObject({ runtime: "server", navStatus: { _tag: "Loading" } });
    await until(() => events.some((e) => e.snapshot?.navStatus._tag === "Success" && e.snapshot.navStatus.title === "Demo page"));
    expect(manager.list("t1").sessions).toHaveLength(1);

    const frames: Uint8Array[] = [];
    const messages: Array<Record<string, unknown>> = [];
    const viewer: PreviewViewer = {
      paused: false,
      sendJson: (message) => messages.push(message),
      sendFrame: (jpeg) => frames.push(jpeg),
      close: () => undefined,
    };
    const tab = manager.attach("t1", snapshot.tabId, viewer, { maxWidth: 800, maxHeight: 600 })!;
    expect(messages[0]).toMatchObject({ type: "control", canOperate: true, controller: "you" });
    await manager.input(tab, { type: "resize", width: 640, height: 480 }, viewer);
    await until(() => frames.length > 0);
    // JPEG magic bytes.
    expect([frames[0]![0], frames[0]![1]]).toEqual([0xff, 0xd8]);
    manager.ack(tab);

    await manager.input(tab, { type: "probe", x: 10, y: 10 }, viewer);
    expect(messages.find((m) => m.type === "probe")).toMatchObject({ editable: true });

    await manager.input(tab, { type: "mouse", action: "down", x: 10, y: 110, button: "left", buttons: 1, clickCount: 1, modifiers: 0 }, viewer);
    await manager.input(tab, { type: "mouse", action: "up", x: 10, y: 110, button: "left", buttons: 0, clickCount: 1, modifiers: 0 }, viewer);
    await until(() => events.some((e) => e.snapshot?.navStatus.title === "Two" && e.snapshot.canGoBack));
    const before = events.length;
    await manager.input(tab, { type: "history", delta: -1 }, viewer);
    await until(() => events.slice(before).some((e) => e.snapshot?.navStatus.title === "Demo page" && e.snapshot.canGoBack === false));

    manager.detach(tab, viewer);
    manager.close({ threadId: "t1" });
    expect(events.at(-1)?.type).toBe("closed");
    expect(manager.list("t1").sessions).toEqual([]);
    stop();
  }, 40_000);
  test.skipIf(browser === null)("a viewer that attaches before the page loads still gets frames", async () => {
    // The tab starts on about:blank and moves to another site's renderer; the screencast follows.
    const snapshot = manager.open({ threadId: "t2", url: `http://127.0.0.1:${site.port}/` });
    const frames: Uint8Array[] = [];
    const viewer: PreviewViewer = { paused: false, sendJson: () => undefined, sendFrame: (jpeg) => frames.push(jpeg), close: () => undefined };
    const tab = manager.attach("t2", snapshot.tabId, viewer, { maxWidth: 800, maxHeight: 600 })!;
    await until(() => frames.length > 0);
    manager.ack(tab);
    manager.close({ threadId: "t2" });
  }, 30_000);
});
