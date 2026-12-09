// server.runStorageCleanup / getStorageCleanupReport: removes the worktrees that the storage
// settings let go (deleted or archived threads, threads idle past a number of days), never one
// with work left in it. A worktree is kept when it has the local files the keep rule names or
// commits no remote branch holds. Only folders under the worktrees root are ever touched, and
// git removes the checkout; its branch stays.
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";
import { git } from "./vcs.ts";

type Json = Record<string, any>;

export interface CleanupThread {
  id: string;
  title: string;
  worktreePath: string | null;
  workspaceRoot: string | null;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  settledAt?: string | null;
}

export interface StorageCleanupOptions {
  worktreesRoot: string;
  threads: () => CleanupThread[];
  rules: () => Json;
  now?: () => number;
}

const DAY = 24 * 60 * 60 * 1000;

/** Why a worktree must stay, or null when nothing in it would be lost. */
export async function workLeft(path: string, keepWhen: string): Promise<string | null> {
  const args =
    keepWhen === "tracked-changes"
      ? ["status", "--porcelain", "--untracked-files=no"]
      : keepWhen === "any-local-files"
        ? ["status", "--porcelain", "--ignored"]
        : ["status", "--porcelain"];
  const status = await git(path, args);
  if (status.code !== 0) return "Git could not read this worktree.";
  if (status.stdout.trim() !== "") {
    return keepWhen === "tracked-changes" ? "It has changes to tracked files." : "It has local files that are not committed.";
  }
  const unpushed = await git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  if (unpushed.code === 0 && Number(unpushed.stdout.trim()) > 0) return "It has commits no remote branch holds.";
  return null;
}

export function storageCleanupHandlers(options: StorageCleanupOptions): PlainHandlers {
  const now = options.now ?? Date.now;
  const root = resolve(options.worktreesRoot) + sep;
  let last: Json | null = null;
  const listeners = new Set<() => void>();

  const due = (thread: CleanupThread, rules: Json): string | null => {
    if (thread.deletedAt !== null && rules.worktreeOnDelete) return "Its thread was deleted.";
    if (thread.archivedAt !== null && rules.worktreeOnDelete) return "Its thread was archived.";
    const idle = now() - Date.parse(thread.updatedAt);
    if (typeof rules.worktreeAfterDays === "number" && idle > rules.worktreeAfterDays * DAY) {
      return `Its thread has been idle for more than ${rules.worktreeAfterDays} days.`;
    }
    if (
      typeof rules.worktreeSettledAfterDays === "number" &&
      thread.settledAt &&
      now() - Date.parse(thread.settledAt) > rules.worktreeSettledAfterDays * DAY
    ) {
      return `Its thread settled more than ${rules.worktreeSettledAfterDays} days ago.`;
    }
    return null;
  };

  const run = async (trigger: "automatic" | "manual") => {
    const startedAt = new Date(now()).toISOString();
    const rules = options.rules() ?? {};
    const entries: Json[] = [];
    const seen = new Set<string>();
    for (const thread of options.threads()) {
      const path = thread.worktreePath;
      if (!path || seen.has(path) || !resolve(path).startsWith(root) || !existsSync(path)) continue;
      seen.add(path);
      const reason = due(thread, rules);
      if (!reason) continue;
      // Another live thread still working in the same folder keeps it.
      const sharer = options
        .threads()
        .find((other) => other.id !== thread.id && other.worktreePath === path && due(other, rules) === null);
      const base = {
        kind: "worktree",
        path,
        projectPath: thread.workspaceRoot,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      if (sharer) {
        entries.push({ ...base, outcome: "kept", reason: `"${sharer.title}" still uses it.` });
        continue;
      }
      const left = await workLeft(path, rules.worktreeKeepWhen ?? "uncommitted-changes");
      if (left) {
        entries.push({ ...base, outcome: "kept", reason: left });
        continue;
      }
      const removed = await git(thread.workspaceRoot ?? path, ["worktree", "remove", "--force", path]);
      entries.push(
        removed.code === 0
          ? { ...base, outcome: "removed", reason }
          : { ...base, outcome: "failed", reason: removed.stderr.trim().split("\n")[0] || "git worktree remove failed." },
      );
    }
    const count = (outcome: string) => entries.filter((e) => e.outcome === outcome).length;
    last = {
      trigger,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
      entries: entries.slice(0, 200),
      counts: { removed: count("removed"), kept: count("kept"), failed: count("failed") },
      omittedCount: Math.max(0, entries.length - 200),
      bytesFreed: 0,
    };
    for (const listener of listeners) listener();
    return last;
  };

  return {
    "server.runStorageCleanup": async () => run("manual"),
    "server.getStorageCleanupReport": (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        const send = () => push(last);
        send();
        listeners.add(send);
        return () => listeners.delete(send);
      }),
  };
}
