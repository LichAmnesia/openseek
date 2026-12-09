// projects.* file access inside a workspace: the @-mention and file-tree listings, ranked
// path search, content search, ignored files, and reading/writing files under the root.
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectWriteFileError,
} from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";
import { git } from "./vcs.ts";

const MAX_LISTED_FILES = 50_000;
const READ_LIMIT_BYTES = 2 * 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".DS_Store"]);
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

interface FileIndex {
  readonly files: string[];
  readonly truncated: boolean;
  readonly at: number;
}

async function walk(root: string): Promise<FileIndex> {
  const files: string[] = [];
  const queue = [""];
  while (queue.length > 0 && files.length < MAX_LISTED_FILES) {
    const dir = queue.shift()!;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return { files, truncated: files.length >= MAX_LISTED_FILES, at: Date.now() };
}

/** Tracked and untracked-but-not-ignored files; a plain walk outside git. */
async function listFiles(root: string): Promise<FileIndex> {
  const result = await git(root, ["ls-files", "-co", "--exclude-standard", "-z"]);
  if (result.code !== 0) return walk(root);
  const files = result.stdout.split("\u0000").filter(Boolean);
  return {
    files: files.slice(0, MAX_LISTED_FILES),
    truncated: files.length > MAX_LISTED_FILES,
    at: Date.now(),
  };
}

function directoriesOf(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let index = file.indexOf("/");
    while (index !== -1) {
      dirs.add(file.slice(0, index));
      index = file.indexOf("/", index + 1);
    }
  }
  return [...dirs];
}

/** Lower is better; null when the query does not match. */
export function rankPath(path: string, query: string): number | null {
  if (query.length === 0) return path.split("/").length * 1000 + path.length;
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  const q = query.toLowerCase();
  if (name === q) return 0 + path.length;
  if (name.startsWith(q)) return 1000 + path.length;
  if (name.includes(q)) return 2000 + path.length;
  if (lower.includes(q)) return 3000 + path.length;
  let at = 0;
  for (const char of q) {
    at = lower.indexOf(char, at);
    if (at === -1) return null;
    at += 1;
  }
  return 4000 + path.length;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Resolves `relativePath` under `cwd`, refusing anything that escapes the workspace root. */
async function resolveInside(cwd: string, relativePath: string) {
  const root = await realpath(cwd);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + sep)) {
    return { root, target, failure: "workspace_path_outside_root" as const };
  }
  const real = await realpath(target).catch(() => null);
  if (real !== null && real !== root && !real.startsWith(root + sep)) {
    return { root, target, failure: "resolved_path_outside_root" as const };
  }
  return { root, target, failure: null };
}

export function projectFileHandlers(): PlainHandlers {
  // Listings are cached briefly per root: the @-menu searches on every keystroke.
  const cache = new Map<string, Promise<FileIndex>>();
  const index = (cwd: string) => {
    const cached = cache.get(cwd);
    if (cached) return cached;
    const fresh = listFiles(cwd);
    cache.set(cwd, fresh);
    setTimeout(() => cache.delete(cwd), 5_000);
    return fresh;
  };

  return {
    "projects.searchEntries": async (input: {
      cwd: string;
      query: string;
      limit: number;
      kind?: "file" | "directory";
      imageOnly?: boolean;
    }) => {
      const { files, truncated } = await index(input.cwd);
      const candidates: Array<{ path: string; kind: "file" | "directory" }> = [];
      if (input.kind !== "directory") {
        for (const path of files) {
          if (!input.imageOnly || IMAGE_EXTENSIONS.test(path)) candidates.push({ path, kind: "file" });
        }
      }
      if (input.kind !== "file" && !input.imageOnly) {
        for (const path of directoriesOf(files)) candidates.push({ path, kind: "directory" });
      }
      const ranked: Array<{ entry: (typeof candidates)[number]; rank: number }> = [];
      for (const entry of candidates) {
        const rank = rankPath(entry.path, input.query);
        if (rank !== null) ranked.push({ entry, rank });
      }
      ranked.sort((a, b) => a.rank - b.rank || a.entry.path.localeCompare(b.entry.path));
      return {
        entries: ranked.slice(0, input.limit).map((r) => r.entry),
        truncated: truncated || ranked.length > input.limit,
      };
    },

    "projects.listEntries": async (input: { cwd: string; directoryPath?: string }) => {
      const prefix = (input.directoryPath ?? "").replace(/^\/+|\/+$/g, "");
      const { files, truncated } = await index(input.cwd).catch((cause) => {
        throw new ProjectListEntriesError({ cwd: input.cwd, cause } as never);
      });
      const children = new Map<string, "file" | "directory">();
      for (const file of files) {
        if (prefix && !file.startsWith(`${prefix}/`)) continue;
        const rest = prefix ? file.slice(prefix.length + 1) : file;
        const slash = rest.indexOf("/");
        const name = slash === -1 ? rest : rest.slice(0, slash);
        const path = prefix ? `${prefix}/${name}` : name;
        if (slash !== -1) children.set(path, "directory");
        else if (!children.has(path)) children.set(path, "file");
      }
      const entries = [...children].map(([path, kind]) => ({ path, kind }));
      entries.sort((a, b) =>
        a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === "directory" ? -1 : 1,
      );
      return { entries, truncated };
    },

    "projects.listIgnoredFiles": async (input: { cwd: string; query?: string }) => {
      const result = await git(input.cwd, [
        "ls-files",
        "-o",
        "-i",
        "--exclude-standard",
        "--directory",
        "-z",
      ]);
      if (result.code !== 0) return { files: [], truncated: false };
      const query = input.query?.toLowerCase() ?? "";
      const files: Array<{ path: string; byteLength: number }> = [];
      for (const path of result.stdout.split("\u0000").filter(Boolean)) {
        if (path.endsWith("/") || (query && !path.toLowerCase().includes(query))) continue;
        const info = await stat(join(input.cwd, path)).catch(() => null);
        if (info?.isFile()) files.push({ path, byteLength: info.size });
        if (files.length >= 500) return { files, truncated: true };
      }
      return { files, truncated: false };
    },

    "projects.searchContents": async (input: {
      cwd: string;
      query: string;
      limit: number;
      caseSensitive: boolean;
      wholeWord: boolean;
      useRegex: boolean;
    }) => {
      let regexFallbackError: string | undefined;
      let source = input.useRegex ? input.query : escapeRegex(input.query);
      if (input.useRegex) {
        try {
          new RegExp(source);
        } catch (error) {
          regexFallbackError = (error as Error).message;
          source = escapeRegex(input.query);
        }
      }
      if (input.wholeWord) source = `\\b(?:${source})\\b`;
      const pattern = new RegExp(source, input.caseSensitive ? "g" : "gi");
      const { files } = await index(input.cwd);
      const matches: Array<Record<string, unknown>> = [];
      outer: for (const path of files) {
        const absolute = join(input.cwd, path);
        const info = await stat(absolute).catch(() => null);
        if (!info || info.size > READ_LIMIT_BYTES) continue;
        const text = await readFile(absolute, "utf8").catch(() => null);
        if (text === null || text.includes("\u0000")) continue;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!;
          pattern.lastIndex = 0;
          const ranges: Array<{ start: number; end: number }> = [];
          for (let m = pattern.exec(line); m !== null; m = pattern.exec(line)) {
            if (m[0].length === 0) {
              pattern.lastIndex += 1;
              continue;
            }
            ranges.push({ start: m.index, end: m.index + m[0].length });
          }
          if (ranges.length === 0) continue;
          matches.push({ path, lineNumber: i + 1, lineContent: line.slice(0, 1000), matchRanges: ranges });
          if (matches.length >= input.limit) break outer;
        }
      }
      return {
        matches,
        truncated: matches.length >= input.limit,
        ...(regexFallbackError ? { regexFallbackError } : {}),
      };
    },

    "projects.readFile": async (input: {
      cwd: string;
      relativePath: string;
      allowMissing?: boolean;
    }) => {
      const base = { cwd: input.cwd, relativePath: input.relativePath };
      const { root, target, failure } = await resolveInside(input.cwd, input.relativePath);
      if (failure) throw new ProjectReadFileError({ ...base, failure, resolvedWorkspaceRoot: root } as never);
      const info = await stat(target).catch(() => null);
      if (!info) {
        if (input.allowMissing) {
          return { relativePath: input.relativePath, contents: "", byteLength: 0, truncated: false, exists: false };
        }
        throw new ProjectReadFileError({ ...base, failure: "operation_failed", resolvedPath: target } as never);
      }
      if (!info.isFile()) {
        throw new ProjectReadFileError({ ...base, failure: "path_not_file", resolvedPath: target } as never);
      }
      const bytes = new Uint8Array(await Bun.file(target).slice(0, READ_LIMIT_BYTES).arrayBuffer());
      if (bytes.includes(0)) {
        throw new ProjectReadFileError({ ...base, failure: "binary_file", resolvedPath: target } as never);
      }
      return {
        relativePath: input.relativePath,
        contents: new TextDecoder().decode(bytes),
        byteLength: info.size,
        truncated: info.size > READ_LIMIT_BYTES,
        exists: true,
      };
    },

    "projects.writeFile": async (input: { cwd: string; relativePath: string; contents: string }) => {
      const base = { cwd: input.cwd, relativePath: input.relativePath };
      const { root, target, failure } = await resolveInside(input.cwd, input.relativePath);
      if (failure) throw new ProjectWriteFileError({ ...base, failure, resolvedWorkspaceRoot: root } as never);
      try {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, input.contents);
      } catch (cause) {
        throw new ProjectWriteFileError({ ...base, failure: "operation_failed", resolvedPath: target, cause } as never);
      }
      cache.delete(input.cwd);
      return { relativePath: relative(root, target) || input.relativePath };
    },
  } as PlainHandlers;
}
