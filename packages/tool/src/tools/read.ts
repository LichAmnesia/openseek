import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Tool, ToolResult } from "../types.ts";
import { resolveReadable } from "../workspace.ts";

const DEFAULT_LIMIT = 2000;
const DEFAULT_COL_LIMIT = 2000;
const MAX_COL_LIMIT = 20000;
/** One call's output. Line and column limits alone allow millions of characters, and context is what runs out. */
export const MAX_READ_CHARS = 100_000;
const SNIFF_BYTES = 8192;
/** Share of undecodable or control characters above which a file is not text. */
const BINARY_RATIO = 0.3;
const MAGIC: Array<[string, number[]]> = [
  ["PNG image", [0x89, 0x50, 0x4e, 0x47]],
  ["JPEG image", [0xff, 0xd8, 0xff]],
  ["GIF image", [0x47, 0x49, 0x46, 0x38]],
  ["PDF", [0x25, 0x50, 0x44, 0x46, 0x2d]],
];

const inputSchema = z.object({
  path: z.string().min(1).describe("Path to read (relative to cwd, or any absolute path)"),
  offset: z.number().int().min(0).optional().describe("Line offset (0-based)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50000)
    .optional()
    .describe(`Max lines to return (default ${DEFAULT_LIMIT})`),
  col_offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Character offset (0-based) within each returned line to start from (default 0). " +
        "Use it to page through very long lines; truncated lines end with a marker telling you the next col_offset.",
    ),
  col_limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_COL_LIMIT)
    .optional()
    .describe(
      `Max characters shown per line, starting at col_offset (default ${DEFAULT_COL_LIMIT}, max ${MAX_COL_LIMIT}). ` +
        "Longer lines are cut and end with a [line N truncated …] marker.",
    ),
});

type ReadInput = z.infer<typeof inputSchema>;

interface ColWindow {
  path: string;
  colOffset: number;
  colLimit: number;
  /** Echo col_limit in the paging hint only when the caller chose one. */
  explicitLimit: boolean;
}

/**
 * Cut one line to the [colOffset, colOffset + colLimit) window. When more
 * characters remain past the window, append a marker that says exactly how
 * to fetch the next chunk — never truncate silently.
 */
function windowLine(line: string, lineNo: number, w: ColWindow): { text: string; cut: boolean } {
  const start = Math.min(w.colOffset, line.length);
  const end = Math.min(w.colOffset + w.colLimit, line.length);
  const shown = line.slice(start, end);
  if (end >= line.length) return { text: shown, cut: false };
  const next: Record<string, unknown> = {
    path: w.path,
    offset: lineNo - 1,
    limit: 1,
    col_offset: end,
  };
  if (w.explicitLimit) next.col_limit = w.colLimit;
  const marker =
    `…[line ${lineNo} truncated: shown ${start}-${end} of ${line.length} chars; ` +
    `call read with ${JSON.stringify(next)}]`;
  return { text: shown + marker, cut: true };
}

/** What a file is, when it is not text. Read as text, a screenshot costs about a token per byte (OPEN-ISSUES P9). */
export function binaryKind(bytes: Uint8Array): string | null {
  for (const [name, magic] of MAGIC) {
    if (magic.every((b, i) => bytes[i] === b)) return name;
  }
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return "WEBP image";
  if (bytes.includes(0)) return "binary file";
  const text = new TextDecoder("utf-8").decode(bytes, { stream: true });
  if (text.length === 0) return null;
  let bad = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0xfffd || (c < 0x20 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27)) bad += 1;
  }
  return bad / text.length > BINARY_RATIO ? "binary file" : null;
}

const NOTEBOOK_RE = /\.ipynb$/i;

function readNotebook(content: string): string {
  const nb = JSON.parse(content) as {
    cells?: Array<{ cell_type?: string; source?: string | string[] }>;
  };
  const cells = nb.cells ?? [];
  const out: string[] = [];
  cells.forEach((cell, idx) => {
    const kind = cell.cell_type ?? "unknown";
    const src = Array.isArray(cell.source) ? cell.source.join("") : (cell.source ?? "");
    out.push(`# cell[${idx}] (${kind})`);
    out.push(src);
    out.push("");
  });
  return out.join("\n");
}

const read: Tool<typeof inputSchema> = {
  name: "read",
  description:
    `Read a text file, with optional offset/limit for paging lines and col_offset/col_limit for paging very long lines. Returns at most ${MAX_READ_CHARS} characters per call and says where to continue. Images and other binary files are refused: this tool cannot show them.`,
  inputSchema,
  permission: "auto",
  async call(input: ReadInput, ctx): Promise<ToolResult> {
    const { abs, relToCwd } = resolveReadable(ctx.cwd, input.path);
    const file = Bun.file(abs);
    if (!(await file.exists())) {
      return { kind: "error", message: `file not found: ${relToCwd}` };
    }
    const kind = binaryKind(new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer()));
    if (kind) {
      return {
        kind: "error",
        message:
          `${relToCwd} is a ${kind} (${file.size} bytes), not text, so read cannot return it. You cannot view images or other binary files with this tool. ` +
          "Use a shell command that reports what you need (file type, dimensions, size, a text extract). If the task needs someone to look at it, say so in your result.",
      };
    }
    const raw = NOTEBOOK_RE.test(abs) ? readNotebook(readFileSync(abs, "utf8")) : await file.text();

    const lines = raw.split("\n");
    const offset = input.offset ?? 0;
    const limit = input.limit ?? DEFAULT_LIMIT;
    const slice = lines.slice(offset, offset + limit);

    const win: ColWindow = {
      path: input.path,
      colOffset: input.col_offset ?? 0,
      colLimit: input.col_limit ?? DEFAULT_COL_LIMIT,
      explicitLimit: input.col_limit !== undefined,
    };
    let truncatedCount = 0;
    const shown: string[] = [];
    let chars = 0;
    for (const [i, line] of slice.entries()) {
      const num = offset + i + 1;
      const { text, cut } = windowLine(line, num, win);
      const row = `${num.toString().padStart(6, " ")}\t${text}`;
      // Always at least one line: a line is already bounded by its column window.
      if (shown.length > 0 && chars + row.length > MAX_READ_CHARS) break;
      if (cut) truncatedCount++;
      shown.push(row);
      chars += row.length + 1;
    }
    const formatted = shown.join("\n");

    const totalLines = lines.length;
    const shownEnd = Math.min(offset + shown.length, totalLines);
    let header = `# ${relToCwd} — lines ${offset + 1}-${shownEnd} of ${totalLines}`;
    if (shown.length < slice.length) {
      const next: Record<string, unknown> = { path: input.path, offset: shownEnd };
      if (input.col_offset !== undefined) next.col_offset = input.col_offset;
      if (input.col_limit !== undefined) next.col_limit = input.col_limit;
      header += `\n# output capped at ${MAX_READ_CHARS} characters; to continue, call read with ${JSON.stringify(next)}`;
    }
    if (truncatedCount > 0) {
      const noun = truncatedCount === 1 ? "line" : "lines";
      header +=
        `\n# ${truncatedCount} ${noun} extend past the shown ${win.colLimit}-char window (truncated); ` +
        "follow each [line N truncated …] marker (col_offset) to read the rest";
    }
    return { kind: "text", text: `${header}\n${formatted}` };
  },
};

export default read;
