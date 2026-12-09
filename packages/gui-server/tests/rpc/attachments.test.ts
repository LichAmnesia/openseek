import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAttachmentPaths } from "../../src/orch2/openseek.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { AssetRegistry, assetHandlers } from "../../src/rpc/handlers/assets.ts";
import { AttachmentStore, attachmentHandlers } from "../../src/rpc/handlers/attachments.ts";
import { rpc } from "./harness.ts";

const store = new AttachmentStore(mkdtempSync(join(tmpdir(), "attachments-")));
const registry = new AssetRegistry();
const info = { environmentId: "env-att", label: "T", serverVersion: "0.1.14", cwd: tmpdir() };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: {
    ...attachmentHandlers(store),
    ...assetHandlers({ registry, threadCwd: () => undefined, attachmentPath: (id) => store.pathOf(id) }),
  },
  routes: (request, pathname) => registry.serve(pathname) ?? store.receive(request, pathname),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

describe("attachments", () => {
  test("an upload slot takes exactly its bytes once, then serves back as an asset", async () => {
    const slot: any = await call.value((c) =>
      c("attachments.createUploadUrl", { name: "shot.png", mimeType: "image/png", sizeBytes: 3 }),
    );
    expect(slot.attachmentId).toMatch(/^pending-[0-9a-f-]{36}-png$/);
    expect(slot.relativeUrl).toMatch(/^\/api\/attachments\/upload\/[\w-]+$/);
    expect((await fetch(base + slot.relativeUrl, { method: "POST", body: "toolong" })).status).toBe(400);
    expect((await fetch(base + slot.relativeUrl, { method: "POST", body: "abc" })).status).toBe(204);
    expect((await fetch(base + slot.relativeUrl, { method: "POST", body: "abc" })).status).toBe(404);

    const asset: any = await call.value((c) =>
      c("assets.createUrl", { resource: { _tag: "attachment", attachmentId: slot.attachmentId, disposition: "inline" } }),
    );
    expect(await (await fetch(base + asset.relativeUrl)).text()).toBe("abc");
  });

  test("a sent upload is claimed for its thread; releasing the pending id keeps the sent copy", async () => {
    const slot: any = await call.value((c) =>
      c("attachments.createUploadUrl", { type: "file", name: "notes.md", mimeType: "text/markdown", sizeBytes: 2 }),
    );
    expect(slot.attachmentId).toEndWith("-md");
    await fetch(base + slot.relativeUrl, { method: "POST", body: "hi" });
    const [claimed] = store.claim("Thread-1", [{ type: "file", id: slot.attachmentId, name: "notes.md" }]);
    expect(String(claimed!.id)).toStartWith("thread-1-");
    await call.value((c) => c("attachments.delete", { attachmentId: slot.attachmentId }));
    expect(store.pathOf(slot.attachmentId)).toBeNull();
    expect(readFileSync(store.pathOf(String(claimed!.id))!, "utf8")).toBe("hi");
    // Sent attachments are not pending: delete leaves them.
    await call.value((c) => c("attachments.delete", { attachmentId: String(claimed!.id) }));
    expect(existsSync(store.pathOf(String(claimed!.id))!)).toBe(true);
  });

  test("inline images persist from data URLs", async () => {
    const result: any = await call.value((c) =>
      c("assets.persistChatAttachments", {
        threadId: "t-9",
        messageId: "m-1",
        attachments: [
          { type: "image", name: "dot.png", mimeType: "image/png", sizeBytes: 3, dataUrl: "data:image/png;base64,YWJj" },
        ],
      }),
    );
    const [image] = result.attachments;
    expect(image).toMatchObject({ type: "image", name: "dot.png", mimeType: "image/png", sizeBytes: 3 });
    expect(readFileSync(store.pathOf(image.id)!, "utf8")).toBe("abc");
  });

  test("the model sees attachments as paths", () => {
    expect(withAttachmentPaths("look", [{ id: "a", name: "x.png", mimeType: "image/png" }], () => "/d/a")).toBe(
      "look\n\nAttached files:\n- x.png (image/png): /d/a",
    );
    expect(withAttachmentPaths("plain", [], () => null)).toBe("plain");
  });
});
