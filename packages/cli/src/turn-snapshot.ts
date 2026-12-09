// File snapshots behind /undo and /redo.
//
// Keeps a shadow git dir under ~/.openseek/snapshots and uses the project as
// its work tree, so the user's own repo (index, refs, history) is never
// touched. A snapshot is a tree object; restoring rewrites only the paths that
// differ. .gitignore is honored, so ignored files are neither saved nor
// reverted. Outside a git repo snapshots are unavailable (same requirement as
// OpenCode) and /undo only rewinds the conversation.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface RestoreResult {
  /** Tree of the work tree as it was before the restore (redo target). */
  current: string;
  /** Number of paths rewritten or removed. */
  changed: number;
}

export interface TurnSnapshots {
  /** Snapshot the work tree. Null when not in a git repo or on timeout. */
  take(): Promise<string | null>;
  /** Make the work tree match `tree`. Throws when it cannot. */
  restore(tree: string): Promise<RestoreResult>;
}

export interface TurnSnapshotOptions {
  cwd: string;
  /** Parent of the shadow git dirs. Default ~/.openseek/snapshots. */
  dir?: string;
  timeoutMs?: number;
}

const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECKOUT_BATCH = 200;

class GitError extends Error {
  /** True when a partial result must not be trusted (timeout, fatal error). */
  constructor(
    message: string,
    readonly fatal: boolean,
  ) {
    super(message);
  }
}

function run(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return new Promise((done, fail) => {
    execFile(
      "git",
      args,
      { cwd, env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) fail(new GitError(stderr.trim() || err.message, err.killed === true || err.code === 128));
        else done(stdout);
      },
    );
  });
}

export function createTurnSnapshots(opts: TurnSnapshotOptions): TurnSnapshots {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const parent = opts.dir ?? join(homedir(), ".openseek", "snapshots");
  let repo: Promise<{ top: string; gitDir: string } | null> | undefined;

  const open = (): Promise<{ top: string; gitDir: string } | null> => {
    repo ??= (async () => {
      let top: string;
      try {
        top = (await run(["rev-parse", "--show-toplevel"], opts.cwd, timeoutMs)).trim();
      } catch {
        return null;
      }
      const gitDir = join(parent, createHash("sha1").update(top).digest("hex").slice(0, 16));
      if (!existsSync(join(gitDir, "HEAD"))) {
        mkdirSync(gitDir, { recursive: true });
        await run(["--git-dir", gitDir, "--work-tree", top, "init", "--quiet", "--template="], top, timeoutMs);
        for (const [key, value] of [
          ["core.autocrlf", "false"],
          ["core.longpaths", "true"],
          ["core.fsmonitor", "false"],
          ["gc.auto", "0"],
        ] as const) {
          await run(["--git-dir", gitDir, "config", key, value], top, timeoutMs);
        }
      }
      return { top, gitDir };
    })().catch(() => null);
    return repo;
  };

  const shadow = (r: { top: string; gitDir: string }, args: string[]): Promise<string> =>
    run(["--git-dir", r.gitDir, "--work-tree", r.top, "--literal-pathspecs", ...args], r.top, timeoutMs);

  /** Snapshots hold no refs, so old trees are garbage; prune them daily. */
  const pruneOccasionally = (r: { top: string; gitDir: string }): void => {
    const stamp = join(r.gitDir, "openseek-last-gc");
    const last = existsSync(stamp) ? statSync(stamp).mtimeMs : 0;
    if (Date.now() - last < GC_INTERVAL_MS) return;
    writeFileSync(stamp, "");
    if (last === 0) return;
    run(["--git-dir", r.gitDir, "gc", "--quiet", "--prune=7.days"], r.top, 5 * 60_000).catch(() => {});
  };

  const syncExcludes = async (r: { top: string; gitDir: string }): Promise<void> => {
    try {
      const rel = (await run(["rev-parse", "--git-path", "info/exclude"], r.top, timeoutMs)).trim();
      const source = isAbsolute(rel) ? rel : join(r.top, rel);
      if (!existsSync(source)) return;
      mkdirSync(join(r.gitDir, "info"), { recursive: true });
      copyFileSync(source, join(r.gitDir, "info", "exclude"));
    } catch {
      // Without the user's info/exclude we only snapshot a few extra files.
    }
  };

  const writeTree = async (r: { top: string; gitDir: string }): Promise<string> => {
    await syncExcludes(r);
    // A stale index would snapshot the wrong state, so only per-file errors
    // (e.g. one unreadable file under --ignore-errors) may be tolerated.
    await shadow(r, ["add", "--all", "--ignore-errors", "."]).catch((err: unknown) => {
      if (!(err instanceof GitError) || err.fatal) throw err;
    });
    return (await shadow(r, ["write-tree"])).trim();
  };

  return {
    async take() {
      const r = await open();
      if (!r) return null;
      try {
        const tree = await writeTree(r);
        pruneOccasionally(r);
        return tree;
      } catch {
        return null;
      }
    },

    async restore(tree) {
      const r = await open();
      if (!r) throw new Error("not a git repository");
      const current = await writeTree(r);
      const out = await shadow(r, ["diff-tree", "-r", "--no-renames", "-z", "--name-status", tree, current]);
      const parts = out.split("\0").filter(Boolean);
      const toRemove: string[] = [];
      const toWrite: string[] = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const path = parts[i + 1] as string;
        // "A": in the current tree only, so it did not exist at `tree`.
        (parts[i]?.startsWith("A") ? toRemove : toWrite).push(path);
      }
      // Removals first so a path that went file → dir (or back) can be written.
      for (const path of toRemove) removeInside(r.top, path);
      for (let i = 0; i < toWrite.length; i += CHECKOUT_BATCH) {
        await shadow(r, ["checkout", tree, "--", ...toWrite.slice(i, i + CHECKOUT_BATCH)]);
      }
      return { current, changed: toRemove.length + toWrite.length };
    },
  };
}

/** Delete one snapshot-tracked file and any directories that leaves empty. */
function removeInside(top: string, path: string): void {
  const abs = resolve(top, path);
  const rel = relative(top, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;
  try {
    // Not recursive: an embedded repo shows up as one path; never delete those.
    rmSync(abs, { force: true });
  } catch {
    return;
  }
  for (let dir = dirname(abs); dir !== top && dir.startsWith(top); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}
