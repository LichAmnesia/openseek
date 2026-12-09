import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFrameParser, findRoot, runLspClient, toDiagnostic } from "../src/client.ts";
import { createLspRouter } from "../src/router.ts";

const dir = mkdtempSync(join(tmpdir(), "osk-lsp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, "a.py");
writeFileSync(file, "x = 1\n");
const fixture = join(import.meta.dir, "fixtures", "fake-lsp.ts");

function run(scenario: string, over: { timeoutMs?: number; settleMs?: number; filePath?: string } = {}) {
  return runLspClient({
    argv: [process.execPath, fixture, scenario],
    filePath: over.filePath ?? file,
    languageId: "python",
    rootMarkers: [".git"],
    source: "fake-server",
    timeoutMs: over.timeoutMs ?? 5000,
    settleMs: over.settleMs ?? 100,
  });
}

describe("stdio client against a fake server", () => {
  test("maps severities and 0-based positions to 1-based diagnostics", async () => {
    const r = await run("publish");
    expect(r.outcome).toBe("ok");
    expect(r.diagnostics).toEqual([
      { file, line: 3, col: 5, severity: "error", message: "bad thing — 坏", source: "fake E1" },
      { file, line: 1, col: 1, severity: "warning", message: "meh", source: "fake E1" },
      { file, line: 2, col: 2, severity: "info", message: "fyi", source: "fake E1" },
    ]);
  });

  test("a clean file returns ok well before the hard timeout", async () => {
    const t0 = Date.now();
    const r = await run("clean", { timeoutMs: 8000 });
    expect(r).toEqual({ diagnostics: [], outcome: "ok" });
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("an empty publish during indexing is not taken as the answer", async () => {
    const r = await run("progress", { settleMs: 50 });
    expect(r.outcome).toBe("ok");
    expect(r.diagnostics.map((d) => d.message)).toEqual(["found after indexing"]);
  });

  test("answers workspace/configuration with one entry per item", async () => {
    const r = await run("needs-config");
    expect(r.diagnostics.map((d) => d.message)).toEqual(["configured"]);
  });

  test("a publish for another file does not count", async () => {
    const r = await run("other-file", { timeoutMs: 500 });
    expect(r).toEqual({ diagnostics: [], outcome: "timeout" });
  });

  test("a hung server hits the hard timeout and is killed", async () => {
    const r = await run("hang", { timeoutMs: 300 });
    expect(r).toEqual({ diagnostics: [], outcome: "timeout" });
  });

  test("a server that dies before answering resolves as server-exit", async () => {
    expect(await run("exit-early")).toEqual({ diagnostics: [], outcome: "server-exit" });
  });

  test("a missing file or binary never throws", async () => {
    expect((await run("publish", { filePath: join(dir, "nope.py") })).outcome).toBe("no-file");
    const r = await runLspClient({ argv: [join(dir, "no-such-binary")], filePath: file, languageId: "python", rootMarkers: [], source: "x", timeoutMs: 500, settleMs: 10 });
    expect(r.diagnostics).toEqual([]);
    expect(["spawn-failed", "server-exit"]).toContain(r.outcome);
  });
});

describe("client helpers", () => {
  test("frame parser handles splits inside headers and multi-byte bodies", () => {
    const got: unknown[] = [];
    const parse = createFrameParser((m) => got.push(m));
    const body = Buffer.from(JSON.stringify({ a: "坏坏" }), "utf8");
    const all = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
    for (const b of all) parse(Uint8Array.of(b));
    expect(got).toEqual([{ a: "坏坏" }]);
  });

  test("findRoot picks the nearest marker, else the file's directory", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "Cargo.toml"), "");
    expect(findRoot(join(root, "src", "deep", "m.rs"), ["Cargo.toml"])).toBe(root);
    expect(findRoot(join(root, "src", "deep", "m.rs"), ["no-such-marker"])).toBe(join(root, "src", "deep"));
  });

  test("toDiagnostic tolerates absent fields and object codes", () => {
    expect(toDiagnostic("f", {}, "srv")).toEqual({ file: "f", line: 1, col: 1, severity: "error", message: "", source: "srv" });
    expect(toDiagnostic("f", { code: { value: 7 }, source: "s" }, "srv").source).toBe("s 7");
  });
});

// Real binary: Apple's clangd shim and Arch's clangd both answer --version; skipped where absent.
const clangd = Bun.which("clangd");
const clangdWorks = !!clangd && spawnSync(clangd, ["--version"], { timeout: 5000 }).status === 0;
describe.skipIf(!clangdWorks)("clangd (real)", () => {
  test("reports a real error in a C file", async () => {
    const c = join(dir, "broken.c");
    writeFileSync(c, "int main(void) { return undeclared_thing; }\n");
    const r = await createLspRouter().probeDetailed?.(c);
    expect(r?.status).toEqual({ state: "ok", server: "clangd" });
    expect(r?.diagnostics.some((d) => d.severity === "error" && d.message.includes("undeclared_thing"))).toBe(true);
  }, 30_000);
});
