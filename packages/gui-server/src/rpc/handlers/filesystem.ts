// filesystem.browse and filesystem.getMetadata, after upstream's WorkspaceEntries.browse:
// the folder picker completes a partial path to the directories beside it.
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { FilesystemBrowseError } from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";

const WINDOWS_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\)/;
const EXPLICIT_RELATIVE = /^\.{1,2}(?:[\\/]|$)/;

const expandHome = (path: string, home: string) =>
  path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
};

export interface FilesystemOptions {
  readonly homeDir?: string;
}

export function filesystemHandlers(options: FilesystemOptions = {}): PlainHandlers {
  const home = options.homeDir ?? homedir();
  return {
    "filesystem.browse": async (input: { partialPath: string; cwd?: string }) => {
      const { partialPath, cwd } = input;
      const fail = (failure: string, extra: Record<string, unknown> = {}): never => {
        throw new FilesystemBrowseError({
          partialPath,
          ...(cwd === undefined ? {} : { cwd }),
          failure: failure as never,
          ...extra,
        });
      };
      if (process.platform !== "win32" && WINDOWS_ABSOLUTE.test(partialPath)) {
        fail("windows_path_unsupported", { platform: process.platform });
      }
      let target: string;
      if (!EXPLICIT_RELATIVE.test(partialPath)) {
        target = resolve(expandHome(partialPath, home));
      } else {
        if (!cwd) return fail("current_project_required");
        target = resolve(expandHome(cwd, home), partialPath);
      }
      const endsWithSeparator = /[\\/]$/.test(partialPath) || partialPath === "~";
      const parentPath = endsWithSeparator ? target : dirname(target);
      const prefix = endsWithSeparator ? "" : basename(target);

      let dirents: Awaited<ReturnType<typeof readdirTyped>>;
      try {
        dirents = await readdirTyped(parentPath);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") dirents = [];
        else {
          return fail("read_directory_failed", {
            parentPath,
            ...(code === "ENOENT" ? { pathMissing: true } : {}),
          });
        }
      }

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ name: string; fullPath: string }> = [];
      for (const dirent of dirents) {
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith(".")) ||
          dirent.name.trimEnd() !== dirent.name
        ) {
          continue;
        }
        const fullPath = join(parentPath, dirent.name);
        if (dirent.isDirectory()) entries.push({ name: dirent.name, fullPath });
        else if (dirent.isSymbolicLink()) {
          const target = await stat(fullPath).catch(() => null);
          if (target?.isDirectory()) entries.push({ name: dirent.name, fullPath });
        }
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      return { parentPath, entries };
    },

    "filesystem.getMetadata": async (input: { paths: string[] }) => ({
      entries: await Promise.all(
        input.paths.map(async (path) => {
          const info = await stat(resolve(expandHome(path, home))).catch(() => null);
          if (!info) return null;
          if (info.isDirectory()) return { kind: "directory" };
          if (!info.isFile()) return { kind: "other" };
          const extension = path.split(".").pop()?.toLowerCase() ?? "";
          const mimeType = MIME_BY_EXTENSION[extension];
          return { kind: "file", byteLength: info.size, ...(mimeType ? { mimeType } : {}) };
        }),
      ),
    }),
  };
}

const readdirTyped = (path: string) => readdir(path, { withFileTypes: true });
