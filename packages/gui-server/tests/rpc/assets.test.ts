import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { AssetRegistry, assetHandlers } from "../../src/rpc/handlers/assets.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "assets-"));
const outside = mkdtempSync(join(tmpdir(), "assets-out-"));
mkdirSync(join(root, "public"));
writeFileSync(join(root, "public", "favicon.svg"), "<svg/>");
writeFileSync(join(root, "notes.md"), "# hi");
writeFileSync(join(outside, "shot.png"), "png");
writeFileSync(join(outside, "t1-app-html"), "<!doctype html><p>app</p>");

const registry = new AssetRegistry();
const info = { environmentId: "env-assets", label: "T", serverVersion: "0.1.14", cwd: root };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: assetHandlers({
    registry,
    threadCwd: (id) => (id === "t1" ? root : undefined),
    attachmentPath: (id) => (id === "t1-app-html" ? join(outside, id) : null),
  }),
  routes: (request, pathname) => registry.serve(pathname, request),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

const createUrl = (resource: unknown): Promise<any> => call.value((c) => c("assets.createUrl", { resource }));
const fetchAsset = (relativeUrl: string) => fetch(`http://127.0.0.1:${server.port}${relativeUrl}`);

describe("assets", () => {
  test("a workspace file gets a URL the server then serves", async () => {
    const result = await createUrl({ _tag: "workspace-file", threadId: "t1", path: "notes.md" });
    expect(result.relativeUrl).toMatch(/^\/api\/assets\/[\w-]+\/notes\.md$/);
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    expect(result.fileRevision).toMatch(/^\d+-4$/);
    const response = await fetchAsset(result.relativeUrl);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# hi");
  });

  test("a project favicon is found among upstream's candidates", async () => {
    const result = await createUrl({ _tag: "project-favicon", cwd: root });
    expect(result.sourcePath).toBe(join(root, "public", "favicon.svg"));
    expect(await (await fetchAsset(result.relativeUrl)).text()).toBe("<svg/>");
    await expect(createUrl({ _tag: "project-favicon", cwd: outside })).rejects.toMatchObject({
      _tag: "AssetProjectFaviconNotFoundError",
    });
  });

  test("workspace paths stay inside the workspace; media may live anywhere", async () => {
    await expect(
      createUrl({ _tag: "draft-workspace-file", cwd: root, path: join(outside, "shot.png") }),
    ).rejects.toMatchObject({ _tag: "AssetWorkspacePathValidationError" });
    await expect(createUrl({ _tag: "workspace-file", threadId: "t1", path: "../x" })).rejects.toMatchObject({
      _tag: "AssetWorkspacePathValidationError",
    });
    const media = await createUrl({ _tag: "media-file", threadId: "t1", path: join(outside, "shot.png"), disposition: "attachment" });
    const response = await fetchAsset(media.relativeUrl);
    expect(response.headers.get("content-disposition")).toContain("shot.png");
  });

  test("missing files and unknown threads fail typed; unknown tokens 404", async () => {
    await expect(createUrl({ _tag: "workspace-file", threadId: "t1", path: "nope.md" })).rejects.toMatchObject({
      _tag: "AssetWorkspaceAssetNotFoundError",
    });
    await expect(createUrl({ _tag: "workspace-file", threadId: "zz", path: "notes.md" })).rejects.toMatchObject({
      _tag: "AssetWorkspaceContextNotFoundError",
    });
    expect((await fetchAsset("/api/assets/nope/notes.md")).status).toBe(404);
  });

  test("an MCP app document is served with the host bridge; only its frame gets the proof", async () => {
    const result = await createUrl({
      _tag: "attachment",
      attachmentId: "t1-app-html",
      fileName: "show.html",
      mimeType: "text/html",
      disposition: "inline",
      renderIntent: "mcp-app",
      mcpAppDocumentId: crypto.randomUUID(),
    });
    expect(result.relativeUrl).toMatch(/\/show\.html$/);
    expect(result.mcpAppDocumentProof).toBeString();
    const frame = await fetch(`http://127.0.0.1:${server.port}${result.relativeUrl}`, { headers: { "sec-fetch-dest": "iframe" } });
    expect(frame.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(frame.headers.get("cache-control")).toBe("private, no-store");
    const framed = await frame.text();
    expect(framed).toContain(result.mcpAppDocumentProof);
    expect(framed).toContain("<p>app</p>");
    const read = await (await fetchAsset(result.relativeUrl)).text();
    expect(read).not.toContain(result.mcpAppDocumentProof);
    // Without the app intent the same file downloads, with no proof.
    const plain = await createUrl({ _tag: "attachment", attachmentId: "t1-app-html" });
    expect(plain.mcpAppDocumentProof).toBeUndefined();
  });

  test("a stored page shown inline is served as sandboxed HTML; full screen adds the Escape forwarder", async () => {
    const inline = await createUrl({ _tag: "attachment", attachmentId: "t1-app-html", disposition: "inline" });
    const page = await fetchAsset(inline.relativeUrl);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
    expect(await page.text()).toBe("<!doctype html><p>app</p>");
    const full = await (await fetchAsset(`${inline.relativeUrl}?t3-fullscreen`)).text();
    expect(full).toContain("<script>");
    // Downloaded, it is not a document.
    const download = await createUrl({ _tag: "attachment", attachmentId: "t1-app-html" });
    expect((await fetchAsset(download.relativeUrl)).headers.get("content-type")).not.toContain("text/html");
  });
});
