import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import read, { MAX_READ_CHARS } from "../src/tools/read.ts";
import { cleanupTmpDir, makeCtx, makeTmpDir } from "./helpers.ts";

// C2: `read` must never silently truncate long lines — it windows them and
// tells the model how to fetch the rest via col_offset.

let cwd: string;

beforeEach(() => {
  cwd = makeTmpDir("openseek-read-long-");
});

afterEach(() => {
  cleanupTmpDir(cwd);
});

const MARKER_RE =
  /…\[line (\d+) truncated: shown (\d+)-(\d+) of (\d+) chars; call read with (\{.*\})\]$/;

async function readText(input: Parameters<typeof read.call>[0]): Promise<string> {
  const result = await read.call(input, makeCtx(cwd));
  if (result.kind !== "text") throw new Error(`expected text, got ${result.kind}`);
  return result.text;
}

/** Content of numbered line `n` (everything after the "<num>\t" prefix). */
function lineBody(text: string, n: number): string {
  const prefix = `${n.toString().padStart(6, " ")}\t`;
  const row = text.split("\n").find((l) => l.startsWith(prefix));
  if (row === undefined) throw new Error(`line ${n} not in output`);
  return row.slice(prefix.length);
}

function makeLongLine(len: number): string {
  // Varied content so slicing mistakes (overlap / gaps) are detectable.
  let s = "";
  for (let i = 0; s.length < len; i++) s += `{"k${i}":${i}},`;
  return s.slice(0, len);
}

test("23,110-char single line: first read shows 2000 chars + paging marker", async () => {
  const line = makeLongLine(23110);
  await Bun.write(join(cwd, "big.json"), line);
  const text = await readText({ path: "big.json" });

  expect(text).toContain("# big.json — lines 1-1 of 1");
  expect(text).toContain("# 1 line extend past the shown 2000-char window (truncated)");

  const body = lineBody(text, 1);
  const m = body.match(MARKER_RE);
  expect(m).not.toBeNull();
  if (!m) throw new Error("unreachable");
  expect(m.slice(1, 5)).toEqual(["1", "0", "2000", "23110"]);
  expect(JSON.parse(m[5] ?? "")).toEqual({
    path: "big.json",
    offset: 0,
    limit: 1,
    col_offset: 2000,
  });
  expect(body.slice(0, body.length - m[0].length)).toBe(line.slice(0, 2000));
});

test("following markers with col_offset reconstructs the full line", async () => {
  const line = makeLongLine(23110);
  await Bun.write(join(cwd, "big.json"), line);

  let rebuilt = "";
  let next: Record<string, unknown> | null = { path: "big.json" };
  let calls = 0;
  while (next) {
    calls++;
    if (calls > 50) throw new Error("paging did not terminate");
    const body = lineBody(await readText(next as { path: string }), 1);
    const m = body.match(MARKER_RE);
    if (m) {
      rebuilt += body.slice(0, body.length - m[0].length);
      next = JSON.parse(m[5] ?? "") as Record<string, unknown>;
      expect(Number(m[2])).toBe(rebuilt.length - (Number(m[3]) - Number(m[2])));
    } else {
      rebuilt += body;
      next = null;
    }
  }
  expect(rebuilt).toBe(line);
  expect(calls).toBe(12); // ceil(23110 / 2000)
});

test("explicit col_limit is honoured and echoed in the paging hint", async () => {
  const line = makeLongLine(5000);
  await Bun.write(join(cwd, "mid.txt"), `short\n${line}\n`);
  const text = await readText({ path: "mid.txt", col_limit: 3000 });
  const body = lineBody(text, 2);
  const m = body.match(MARKER_RE);
  if (!m) throw new Error("expected marker");
  expect(m.slice(1, 5)).toEqual(["2", "0", "3000", "5000"]);
  expect(JSON.parse(m[5] ?? "")).toEqual({
    path: "mid.txt",
    offset: 1,
    limit: 1,
    col_offset: 3000,
    col_limit: 3000,
  });
  // Last chunk: no marker, exactly the remainder.
  const tail = await readText({ path: "mid.txt", offset: 1, limit: 1, col_offset: 3000 });
  expect(lineBody(tail, 2)).toBe(line.slice(3000));
  expect(tail).not.toContain("truncated");
});

test("short lines are unaffected and no truncation header is added", async () => {
  await Bun.write(join(cwd, "a.txt"), "alpha\nbeta\n");
  const text = await readText({ path: "a.txt" });
  expect(text).toBe("# a.txt — lines 1-3 of 3\n     1\talpha\n     2\tbeta\n     3\t");
});

test("a line of exactly col_limit chars gets no marker", async () => {
  await Bun.write(join(cwd, "edge.txt"), "x".repeat(2000));
  const text = await readText({ path: "edge.txt" });
  expect(lineBody(text, 1)).toBe("x".repeat(2000));
  expect(text).not.toContain("truncated");
});

test("col_offset beyond a line's length yields empty content, no marker", async () => {
  await Bun.write(join(cwd, "mix.txt"), `tiny\n${"y".repeat(2050)}\n`);
  const text = await readText({ path: "mix.txt", col_offset: 100 });
  expect(lineBody(text, 1)).toBe("");
  expect(lineBody(text, 2)).toBe("y".repeat(1950));
  expect(text).not.toContain("truncated");
});

test("truncation header counts every truncated line", async () => {
  const long = "z".repeat(2100);
  await Bun.write(join(cwd, "multi.txt"), `${long}\nok\n${long}\n${long}`);
  const text = await readText({ path: "multi.txt" });
  expect(text.split("\n")[1]).toBe(
    "# 3 lines extend past the shown 2000-char window (truncated); follow each [line N truncated …] marker (col_offset) to read the rest",
  );
  expect(lineBody(text, 2)).toBe("ok");
  expect(lineBody(text, 4)).toMatch(/…\[line 4 truncated: shown 0-2000 of 2100 chars;/);
});

// P9: a screenshot opened as text was about a token per byte and overflowed the model's window.
test("refuses a PNG and names what it is", async () => {
  await Bun.write(join(cwd, "shot.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]));
  const r = await read.call({ path: "shot.png" }, makeCtx(cwd));
  expect(r.kind).toBe("error");
  expect(r.kind === "error" && r.message).toContain("PNG image");
});

test("refuses binary without a known magic: a NUL, or mostly undecodable bytes", async () => {
  await Bun.write(join(cwd, "nul.dat"), new Uint8Array([65, 66, 0, 67]));
  await Bun.write(join(cwd, "noise.dat"), new Uint8Array(Array.from({ length: 1000 }, (_, i) => 0x80 + (i % 0x40))));
  expect((await read.call({ path: "nul.dat" }, makeCtx(cwd))).kind).toBe("error");
  expect((await read.call({ path: "noise.dat" }, makeCtx(cwd))).kind).toBe("error");
});

test("still reads non-ASCII text and an empty file", async () => {
  await Bun.write(join(cwd, "zh.txt"), "掼蛋 café 🙂\n".repeat(2000));
  await Bun.write(join(cwd, "empty.txt"), "");
  expect(await readText({ path: "zh.txt", limit: 1 })).toContain("掼蛋 café 🙂");
  expect((await read.call({ path: "empty.txt" }, makeCtx(cwd))).kind).toBe("text");
});

test("caps one call's output and the continuation returns the next line", async () => {
  await Bun.write(join(cwd, "big.txt"), Array.from({ length: 5000 }, (_, i) => `L${i}:${"x".repeat(1500)}`).join("\n"));
  const first = await readText({ path: "big.txt" });
  expect(first.length).toBeLessThan(MAX_READ_CHARS + 500);
  const hint = /call read with (\{.*\})/.exec(first.split("\n").slice(0, 3).join("\n"));
  expect(hint).not.toBeNull();
  const next = JSON.parse(hint?.[1] ?? "{}");
  const header = /lines 1-(\d+) of 5000/.exec(first);
  expect(next.offset).toBe(Number(header?.[1]));
  const second = await readText(next);
  expect(lineBody(second, next.offset + 1)).toStartWith(`L${next.offset}:`);
  expect(first).toContain(`L${next.offset - 1}:`);
  expect(first).not.toContain(`L${next.offset}:`);
});

test("a file under the cap has no cap note", async () => {
  await Bun.write(join(cwd, "small.txt"), "a\nb\n");
  expect(await readText({ path: "small.txt" })).not.toContain("output capped");
});
