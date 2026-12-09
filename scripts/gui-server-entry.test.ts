// scripts/gui-server-entry.test.ts — the runtime layout resolution for `openseek gui serve`
// (packages/cli/src/gui.ts): the gui-server entry and the built web app must resolve both from
// a source checkout (repo tree) and from the built bundle layout (dist/), where packages/ does
// not exist next to the CLI.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { guiServerScript, webDistDir } from "../packages/cli/src/gui.ts";

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "openseek-gui-entry-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("source layout: resolves the repo-tree server entry from packages/cli/src", () =>
  withTempDir((dir) => {
    const srcDir = join(dir, "packages", "cli", "src");
    const entry = join(dir, "packages", "gui-server", "src", "rpc", "dev.ts");
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "");
    expect(guiServerScript(srcDir)).toBe(entry);
  }));

test("dist layout: falls back to the bundled gui-server.js next to index.js", () =>
  withTempDir((dir) => {
    // A dist-only layout (installed package or `bun run build` output): no packages/ tree.
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "gui-server.js"), "");
    expect(guiServerScript(distDir)).toBe(join(distDir, "gui-server.js"));
  }));

test("missing entry: fails with a message naming both candidates", () =>
  withTempDir((dir) => {
    expect(() => guiServerScript(join(dir, "dist"))).toThrow(/gui-server entry not found/);
  }));

test("web dist: source layout resolves the repo tree's packages/gui/web/dist", () =>
  withTempDir((dir) => {
    const srcDir = join(dir, "packages", "cli", "src");
    const webDist = join(dir, "packages", "gui", "web", "dist");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, "index.html"), "");
    expect(webDistDir(srcDir)).toBe(webDist);
  }));

test("web dist: dist layout falls back to the bundled dist/web", () =>
  withTempDir((dir) => {
    // A dist-only layout: no packages/ tree, the build copies the web app to dist/web.
    const distDir = join(dir, "dist");
    mkdirSync(join(distDir, "web"), { recursive: true });
    writeFileSync(join(distDir, "web", "index.html"), "");
    expect(webDistDir(distDir)).toBe(join(distDir, "web"));
    // Unbuilt: still names the candidate the caller probes for index.html.
    const empty = join(dir, "other-dist");
    mkdirSync(empty, { recursive: true });
    expect(webDistDir(empty)).toBe(join(empty, "web"));
  }));