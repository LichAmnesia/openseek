// P7: `openseek … --json | slow-reader` lost everything past the 64 KB pipe buffer. Real processes, real pipes.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "stdout-drain-"));
afterAll(() => {
  spawnSync("rm", ["-rf", dir]);
});
const MODULE = resolve(import.meta.dir, "../src/stdout-drain.ts");
const SIZE = 300_000;

function script(name: string, body: string): string {
  const path = join(dir, `${name}.ts`);
  writeFileSync(path, `import { drainStdout, installStdoutDrain } from ${JSON.stringify(MODULE)};\n${body}\n`);
  return path;
}

/** Run under a reader that starts only after the pipe is full, and return what it got. */
function slowRead(path: string, reader = "sleep 1; wc -c"): { out: string; status: number | null } {
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(path)} | (${reader})`;
  const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 30_000 });
  return { out: r.stdout.trim(), status: r.status };
}

describe("piped stdout survives exit", () => {
  test("console.log after something touched process.stdout", () => {
    const p = script("a", `installStdoutDrain();\nvoid process.stdout;\nconsole.log("x".repeat(${SIZE}));\nawait drainStdout();\nprocess.exit(3);`);
    expect(Number(slowRead(p).out)).toBe(SIZE + 1);
  });

  test("process.stdout.write and console.log keep their order", () => {
    const p = script("b", `installStdoutDrain();\nprocess.stdout.write("first\\n" + "x".repeat(${SIZE}) + "\\n");\nconsole.log("second", { a: 1 });\nawait drainStdout();\nprocess.exit(0);`);
    const r = spawnSync("/bin/sh", ["-c", `${JSON.stringify(process.execPath)} ${JSON.stringify(p)} | (sleep 1; tail -n 1)`], { encoding: "utf8", timeout: 30_000 });
    expect(r.stdout.trim()).toBe("second { a: 1 }");
  });

  test("the bug this guards against: without the drain the same script loses data", () => {
    const p = script("c", `void process.stdout;\nconsole.log("x".repeat(${SIZE}));\nprocess.exit(0);`);
    expect(Number(slowRead(p).out)).toBeLessThan(SIZE);
  });

  test("a reader that goes away neither hangs nor crashes", () => {
    const p = script("d", `installStdoutDrain();\nconsole.log("x".repeat(${SIZE}));\nawait drainStdout();\nconsole.error("clean exit");\nprocess.exit(0);`);
    const r = spawnSync("/bin/sh", ["-c", `${JSON.stringify(process.execPath)} ${JSON.stringify(p)} | head -c 10`], { encoding: "utf8", timeout: 20_000 });
    expect(r.error).toBeUndefined();
    expect(r.stdout.length).toBe(10);
    expect(r.stderr).toContain("clean exit");
  });

  test("a reader that never reads hits the limit instead of hanging for ever", () => {
    const p = script("e", `installStdoutDrain();\nconsole.log("x".repeat(${SIZE}));\nawait drainStdout(300);\nconsole.error("gave up");\nprocess.exit(0);`);
    const r = spawnSync("/bin/sh", ["-c", `${JSON.stringify(process.execPath)} ${JSON.stringify(p)} | sleep 2`], { encoding: "utf8", timeout: 20_000 });
    expect(r.stderr).toContain("gave up");
  });

  test("a file or the terminal path is untouched: redirected output is complete", () => {
    const out = join(dir, "out.txt");
    const p = script("f", `installStdoutDrain();\nconsole.log("x".repeat(${SIZE}));\nawait drainStdout();\nprocess.exit(0);`);
    spawnSync("/bin/sh", ["-c", `${JSON.stringify(process.execPath)} ${JSON.stringify(p)} > ${JSON.stringify(out)}`], { timeout: 20_000 });
    expect(Bun.file(out).size).toBe(SIZE + 1);
  });
});
