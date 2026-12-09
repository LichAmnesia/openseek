import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import rootPkg from "../../../package.json" with { type: "json" };
import { buildDefines, buildTimestamp, gitShortSha } from "../../../scripts/build-meta.ts";
import { buildInfo, formatVersion } from "../src/build-info.ts";

const dir = mkdtempSync(join(tmpdir(), "osk-build-info-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const entry = join(import.meta.dir, "..", "src", "build-info.ts");

describe("from source", () => {
  test("buildInfo reports dev and the package version", () => {
    expect(buildInfo()).toEqual({ version: rootPkg.version, sha: null, builtAt: null, dev: true });
  });

  test("--version prints (dev)", () => {
    const cli = join(import.meta.dir, "..", "src", "index.ts");
    const r = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
    expect(r.stdout.trim()).toBe(`openseek ${rootPkg.version} (dev)`);
  });
});

describe("formatVersion", () => {
  test("built form", () => {
    expect(formatVersion({ version: "0.0.11", sha: "68bf1c8", builtAt: "2026-11-06T03:05Z", dev: false })).toBe(
      "openseek 0.0.11 (68bf1c8, 2026-11-06T03:05Z)",
    );
  });
});

describe("build metadata", () => {
  test("timestamp is UTC to the minute", () => {
    expect(buildTimestamp(new Date("2026-11-06T03:05:42.123Z"))).toBe("2026-11-06T03:05Z");
  });

  const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  // Skipped when the tests run from a copy of the tree without .git.
  test.skipIf(head.status !== 0)("gitShortSha matches HEAD in a checkout", () => {
    expect(gitShortSha().replace(/-dirty$/, "")).toBe(head.stdout.trim());
  });

  test("gitShortSha is unknown outside a checkout", () => {
    expect(gitShortSha(dir)).toBe("unknown");
  });

  test("the defines reach a real bundle", async () => {
    const script = join(dir, "main.ts");
    await Bun.write(script, `import { formatVersion, buildInfo } from ${JSON.stringify(entry)};\nconsole.log(formatVersion());\nconsole.log(JSON.stringify(buildInfo()));\n`);
    const built = await Bun.build({
      entrypoints: [script],
      outdir: join(dir, "out"),
      target: "bun",
      minify: true,
      define: buildDefines("abc1234", new Date("2026-11-06T03:05:00Z")),
    });
    expect(built.success).toBe(true);
    const r = spawnSync(process.execPath, [join(dir, "out", "main.js")], { encoding: "utf8" });
    const [line, json] = r.stdout.trim().split("\n");
    expect(line).toBe(`openseek ${rootPkg.version} (abc1234, 2026-11-06T03:05Z)`);
    expect(JSON.parse(json ?? "{}")).toEqual({ version: rootPkg.version, sha: "abc1234", builtAt: "2026-11-06T03:05Z", dev: false });
  });
});
