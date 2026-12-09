// Linux backend of the agent sandbox (AGENT-RUNTIME.md C16): bubblewrap.
//
// The whole filesystem is bound read-only, then write roots are re-bound
// writable and secret paths are masked. Later bwrap ops overlay earlier ones,
// so the order of the argv is the policy.
//
// Deliberately NOT used:
//   --unshare-pid    The worker stores process.pid in the run row and `agent
//                    cancel` / orphan detection signal it, so it must be the host pid.
//   --die-with-parent  It ties the worker to whoever spawned bwrap. Workers must
//                    outlive `agent run` and the Fleet daemon.
//   --unshare-net    The model lives on the LAN.
//   --proc /proc     Not needed without a pid namespace. The bound /proc still
//                    refuses /proc/<host pid>/root (ptrace check across user namespaces).
//
// SQLite is why writeFiles cannot be bound file by file. In WAL mode the
// -wal/-shm siblings are created and unlinked at runtime; if the last host
// connection closes between bwrap start and the worker's open, a per-file bind
// keeps the deleted inode and worker and host then use different WALs, which
// corrupts the database. So the file's directory is bound writable and every
// other existing entry in it is re-bound read-only.
// Known gap: a name that does not exist yet in that directory can be created.

import { mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SandboxSpec } from "./sandbox.ts";

export const BWRAP = "bwrap";

/** Filesystem access used to build the argv; injected so tests run on any platform. */
export interface BwrapFs {
  kind(path: string): "dir" | "file" | null;
  list(dir: string): string[];
  mkdir(dir: string): void;
}

export const nodeBwrapFs: BwrapFs = {
  kind(path) {
    try {
      return statSync(path).isDirectory() ? "dir" : "file";
    } catch {
      return null;
    }
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  mkdir(dir) {
    try {
      mkdirSync(dir);
    } catch {
      // Best effort: the --bind-try below then simply skips this root.
    }
  },
};

/** Trivial command used to detect a working bwrap (missing, or user namespaces blocked). */
export const BWRAP_PROBE_ARGS = ["--ro-bind", "/", "/", "--dev", "/dev", "--", "true"];

const isUnder = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/**
 * A missing source cannot be bound, and a read-only home means the tool could
 * not create it later. Create one level only: that covers ~/.npm or ~/.cargo/registry
 * without leaving macOS-only paths (~/Library/Caches, /private/tmp) on a Linux box.
 */
export function prepareBwrapDirs(spec: SandboxSpec, fs: BwrapFs = nodeBwrapFs): void {
  for (const d of spec.writeDirs) {
    if (fs.kind(d) === null && fs.kind(dirname(d)) === "dir") fs.mkdir(d);
  }
}

/** Options for bwrap, everything up to and including the `--`. */
export function bwrapArgs(spec: SandboxSpec, fs: BwrapFs = nodeBwrapFs): string[] {
  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev"];

  // Directories that hold writable files and are not writable themselves.
  const allowed = new Set(spec.writeFiles.flatMap((f) => [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]));
  const fileDirs = [...new Set(spec.writeFiles.map((f) => dirname(f)))].filter(
    (d) => !spec.writeDirs.some((w) => isUnder(d, w)) && fs.kind(d) === "dir",
  );
  for (const d of fileDirs) {
    args.push("--bind", d, d);
    for (const name of fs.list(d).sort()) {
      const entry = join(d, name);
      if (!allowed.has(entry)) args.push("--ro-bind", entry, entry);
    }
  }

  // After the re-protection above, so ~/.openseek/logs reopens. Parents first.
  for (const d of [...spec.writeDirs].sort((a, b) => a.length - b.length)) args.push("--bind-try", d, d);

  // Last: a secret inside a write root stays masked. Read-only so writes fail
  // instead of vanishing into a tmpfs. A secret that does not exist needs no mask.
  for (const p of spec.denyPaths) {
    const kind = fs.kind(p);
    if (kind === "dir") args.push("--tmpfs", p, "--remount-ro", p);
    else if (kind === "file") args.push("--ro-bind", "/dev/null", p);
  }
  args.push("--");
  return args;
}
