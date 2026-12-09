import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { projectFileHandlers, rankPath } from "../../src/rpc/handlers/projectFiles.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "pf-"));
mkdirSync(join(root, "src/components"), { recursive: true });
mkdirSync(join(root, "dist"));
writeFileSync(join(root, ".gitignore"), "dist/\n*.log\n");
writeFileSync(join(root, "README.md"), "# Demo\nhello world\n");
writeFileSync(join(root, "src/index.ts"), "export const hello = 'world';\nconst Hello = 1;\n");
writeFileSync(join(root, "src/components/Button.tsx"), "export function Button() { return null }\n");
writeFileSync(join(root, "src/logo.png"), new Uint8Array([137, 80, 78, 71, 0, 1]));
writeFileSync(join(root, "dist/out.js"), "built\n");
writeFileSync(join(root, "debug.log"), "noise\n");
await git(root, ["init", "-q"]);

const info = { environmentId: "env-pf", label: "T", serverVersion: "0.1.14", cwd: root };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: projectFileHandlers() });
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("project files", () => {
  test("rankPath prefers exact and prefix basename matches", () => {
    expect(rankPath("src/index.ts", "index.ts")!).toBeLessThan(rankPath("src/index.ts.bak", "index.ts")!);
    expect(rankPath("src/components/Button.tsx", "btn")).not.toBeNull();
    expect(rankPath("src/components/Button.tsx", "zzz")).toBeNull();
  });

  test("searchEntries finds files and folders, skips ignored ones, filters images", async () => {
    const result: any = await call.value((c) =>
      c("projects.searchEntries", { cwd: root, query: "butt", limit: 10 }),
    );
    expect(result.entries[0]).toEqual({ path: "src/components/Button.tsx", kind: "file" });
    const dirs: any = await call.value((c) =>
      c("projects.searchEntries", { cwd: root, query: "comp", limit: 10, kind: "directory" }),
    );
    expect(dirs.entries).toEqual([{ path: "src/components", kind: "directory" }]);
    const all: any = await call.value((c) => c("projects.searchEntries", { cwd: root, query: "", limit: 50 }));
    expect(all.entries.map((e: any) => e.path)).not.toContain("dist/out.js");
    const images: any = await call.value((c) =>
      c("projects.searchEntries", { cwd: root, query: "", limit: 50, imageOnly: true }),
    );
    expect(images.entries.map((e: any) => e.path)).toEqual(["src/logo.png"]);
  });

  test("listEntries lists one level, folders first", async () => {
    const top: any = await call.value((c) => c("projects.listEntries", { cwd: root }));
    expect(top.entries.map((e: any) => e.path)).toEqual(["src", ".gitignore", "README.md"]);
    const src: any = await call.value((c) => c("projects.listEntries", { cwd: root, directoryPath: "src" }));
    expect(src.entries).toEqual([
      { path: "src/components", kind: "directory" },
      { path: "src/index.ts", kind: "file" },
      { path: "src/logo.png", kind: "file" },
    ]);
  });

  test("listIgnoredFiles reports ignored files with sizes", async () => {
    const result: any = await call.value((c) => c("projects.listIgnoredFiles", { cwd: root }));
    expect(result.files).toEqual([{ path: "debug.log", byteLength: 6 }]);
  });

  test("searchContents honors case, whole word and regex, with ranges", async () => {
    const insensitive: any = await call.value((c) =>
      c("projects.searchContents", { cwd: root, query: "hello", limit: 10, caseSensitive: false, wholeWord: false, useRegex: false }),
    );
    expect(insensitive.matches.map((m: any) => `${m.path}:${m.lineNumber}`)).toEqual([
      "README.md:2",
      "src/index.ts:1",
      "src/index.ts:2",
    ]);
    expect(insensitive.matches[0].matchRanges).toEqual([{ start: 0, end: 5 }]);
    const sensitive: any = await call.value((c) =>
      c("projects.searchContents", { cwd: root, query: "Hello", limit: 10, caseSensitive: true, wholeWord: true, useRegex: false }),
    );
    expect(sensitive.matches.length).toBe(1);
    const badRegex: any = await call.value((c) =>
      c("projects.searchContents", { cwd: root, query: "(", limit: 10, caseSensitive: false, wholeWord: false, useRegex: true }),
    );
    expect(typeof badRegex.regexFallbackError).toBe("string");
  });

  test("readFile and writeFile stay inside the workspace", async () => {
    const read: any = await call.value((c) => c("projects.readFile", { cwd: root, relativePath: "README.md" }));
    expect(read.contents).toBe("# Demo\nhello world\n");
    const missing: any = await call.value((c) =>
      c("projects.readFile", { cwd: root, relativePath: "nope.md", allowMissing: true }),
    );
    expect(missing.exists).toBe(false);
    await call.value((c) => c("projects.writeFile", { cwd: root, relativePath: "notes/a.md", contents: "hi" }));
    expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("hi");
    const escaped = await call.run((c) => c("projects.readFile", { cwd: root, relativePath: "../etc/passwd" }));
    expect(JSON.stringify(escaped)).toContain("workspace_path_outside_root");
    const binary = await call.run((c) => c("projects.readFile", { cwd: root, relativePath: "src/logo.png" }));
    expect(JSON.stringify(binary)).toContain("binary_file");
  });
});
