import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Exit from "effect/Exit";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { filesystemHandlers } from "../../src/rpc/handlers/filesystem.ts";
import { rpc } from "./harness.ts";

const home = mkdtempSync(join(tmpdir(), "fs-home-"));
for (const name of ["config", ".config", "Code", "code2", "code10"]) mkdirSync(join(home, name));
writeFileSync(join(home, "codefile.txt"), "hello");
symlinkSync(join(home, "config"), join(home, "conf-link"));
const info = { environmentId: "env-fs", label: "T", serverVersion: "0.1.14", cwd: home };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: filesystemHandlers({ homeDir: home }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

const browse = (partialPath: string, cwd?: string) =>
  call.value((c) => c("filesystem.browse", { partialPath, ...(cwd ? { cwd } : {}) })) as Promise<any>;

describe("filesystem", () => {
  test("a trailing separator lists every directory, dot folders included, sorted numerically", async () => {
    const result = await browse("~/");
    expect(result.parentPath).toBe(home);
    expect(result.entries.map((e: any) => e.name)).toEqual([
      ".config",
      "Code",
      "code2",
      "code10",
      "conf-link",
      "config",
    ].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  });

  test("a partial name filters case-insensitively, hides dot folders, skips files", async () => {
    const result = await browse(`${home}/co`);
    expect(result.entries.map((e: any) => e.name)).toEqual(["Code", "code2", "code10", "conf-link", "config"]);
    expect(result.entries[0].fullPath).toBe(join(home, "Code"));
    const hidden = await browse(`${home}/.c`);
    expect(hidden.entries.map((e: any) => e.name)).toEqual([".config"]);
  });

  test("relative paths need a cwd; a missing folder fails typed", async () => {
    const relative = await browse("./co", home);
    expect(relative.entries.length).toBe(5);
    const noCwd = await call.run((c) => c("filesystem.browse", { partialPath: "./co" }));
    expect(Exit.isFailure(noCwd)).toBe(true);
    expect(JSON.stringify(noCwd)).toContain("current_project_required");
    const missing = await call.run((c) => c("filesystem.browse", { partialPath: `${home}/nope/` }));
    expect(JSON.stringify(missing)).toContain("read_directory_failed");
  });

  test("getMetadata reports kind, size and mime in request order", async () => {
    const result: any = await call.value((c) =>
      c("filesystem.getMetadata", { paths: [`${home}/codefile.txt`, "~/config", `${home}/missing`] }),
    );
    expect(result.entries).toEqual([
      { kind: "file", byteLength: 5, mimeType: "text/plain" },
      { kind: "directory" },
      null,
    ]);
  });
});

