// One background run = one git worktree (`openseek agent run --worktree`), replacing t3d: the agent works on its own
// branch `agent/<name>` in ~/.openseek/worktrees/<repo>/<name>, the dispatcher reviews `agent diff`, harvests by
// committing / merging, then `agent close` removes the worktree. Closing refuses to throw work away unless told to.

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import type { AgentStore, RunRow } from "./store.ts";

export const WORKTREE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
/** Tool caches that never count as work. */
const JUNK_DIRS = new Set([
  "__pycache__",
  "node_modules",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
]);

export interface WorktreeInfo {
  repo: string;
  /** Where in the repo --cwd pointed ("" = top level); the run starts there inside the worktree. */
  sub?: string;
  branch: string;
  base: string;
  baseSha: string;
  path: string;
}

export const WORKTREE_EVENT = "worktree";
export const WORKTREE_CLOSED_EVENT = "worktree-closed";

function git(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  // Repo config must not hide work from us (status.showUntrackedFiles=no, submodule ignore settings).
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "status.showUntrackedFiles=all", ...args]);
  return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
}

export function worktreesRoot(env: Record<string, string | undefined> = process.env): string {
  return env.OPENSEEK_WORKTREES ?? join(homedir(), ".openseek", "worktrees");
}

/** Create `agent/<name>` at `base` in a fresh worktree. Throws a CLI-ready message on any conflict. */
export function createWorktree(
  repoDir: string,
  name: string,
  base = "HEAD",
  env: Record<string, string | undefined> = process.env,
): WorktreeInfo {
  if (!WORKTREE_NAME_RE.test(name))
    throw new Error("--worktree needs --name: lowercase letters, digits and hyphens");
  const top = git(repoDir, "rev-parse", "--show-toplevel");
  if (top.code !== 0) throw new Error(`${repoDir} is not in a git repository`);
  const repo = realpathSync(top.out.trim());
  const sha = git(repo, "rev-parse", "--verify", `${base}^{commit}`);
  if (sha.code !== 0) throw new Error(`base '${base}' is not a commit in ${repo}`);
  const baseSha = sha.out.trim();
  const branch = `agent/${name}`;
  if (git(repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`).code === 0)
    throw new Error(
      `branch ${branch} already exists in ${repo} (unharvested work?): merge or delete it, or pick another name`,
    );
  const sub = relative(repo, realpathSync(repoDir));
  const path = join(worktreesRoot(env), basename(repo), name);
  if (existsSync(path))
    throw new Error(`${path} already exists: close that worker first or pick another name`);
  mkdirSync(join(worktreesRoot(env), basename(repo)), { recursive: true });
  const add = git(repo, "worktree", "add", "-q", "-b", branch, path, baseSha);
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.err.trim().slice(-300)}`);
  return { repo, ...(sub && !sub.startsWith("..") ? { sub } : {}), branch, base, baseSha, path };
}

/** Review text: status, diffstat and (unless `stat`) the full diff vs the base, plus untracked text files. */
export function worktreeDiff(w: WorktreeInfo, stat = false): string {
  if (!existsSync(w.path)) throw new Error(`worktree ${w.path} is gone`);
  const parts = [`# ${w.branch} vs base ${w.baseSha.slice(0, 12)} (${w.path})\n`];
  const status = git(
    w.path,
    "status",
    "--short",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ).out;
  parts.push(
    status
      .split("\n")
      .filter(
        (l) =>
          !(
            l.startsWith("?? ") &&
            l
              .slice(3)
              .split("/")
              .some((p) => JUNK_DIRS.has(p))
          ),
      )
      .join("\n"),
  );
  parts.push(git(w.path, "diff", "--stat", w.baseSha).out);
  if (stat) return parts.join("");
  parts.push(git(w.path, "diff", w.baseSha).out);
  const untracked = git(w.path, "ls-files", "-z", "--others", "--exclude-standard")
    .out.split("\0")
    .filter(Boolean);
  for (const f of untracked) {
    if (f.split("/").some((p) => JUNK_DIRS.has(p))) continue;
    const abs = join(w.path, f);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      parts.push(`\n=== untracked (symlink/special, skipped): ${f}\n`);
      continue;
    }
    const data = head(abs, 20000);
    if (data.includes(0)) {
      parts.push(`\n=== untracked (binary, skipped): ${f}\n`);
      continue;
    }
    parts.push(`\n=== untracked: ${f}\n${data.toString("utf8")}\n`);
  }
  return parts.join("");
}

/** Uncommitted and gitignored output in the worktree (tool caches excluded): what closing would throw away. */
/**
 * Uncommitted and gitignored output in the worktree: what closing would throw away. Tool caches are skipped only
 * for untracked/ignored entries (a tracked file under node_modules/ is real work). Throws when git cannot tell.
 */
export function unharvested(w: WorktreeInfo): { dirty: string[]; ignored: string[] } {
  const st = git(
    w.path,
    "status",
    "--porcelain",
    // matching: an ignored directory is one entry (node_modules/ is not walked file by file)
    "--ignored=matching",
    "--untracked-files=all",
    "--ignore-submodules=none",
  );
  if (st.code !== 0)
    throw new Error(`cannot read the worktree's git status: ${st.err.trim().slice(-200)}`);
  const dirty: string[] = [];
  const ignored: string[] = [];
  for (const l of st.out.split("\n").filter(Boolean)) {
    const f = l.slice(3).replace(/^"|"$/g, "").replace(/\/$/, "");
    const untracked = l.startsWith("?? ") || l.startsWith("!! ");
    if (untracked && f.split("/").some((p) => JUNK_DIRS.has(p))) continue;
    (l.startsWith("!! ") ? ignored : dirty).push(f);
  }
  return { dirty, ignored };
}

function head(path: string, max: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(max);
    return buf.subarray(0, readSync(fd, buf, 0, max, 0));
  } finally {
    closeSync(fd);
  }
}

export interface CloseOpts {
  force?: boolean;
  deleteBranch?: boolean;
  dropUnmerged?: boolean;
  /**
   * Re-closing an already closed worktree to delete the branch it kept: never touch the path (it may belong to a
   * newer worker of the same name), and only delete the branch while it still points at `branchOnly`.
   */
  branchOnly?: string;
}

export interface CloseResult {
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  /** Why the branch was kept although deletion was asked for. */
  keptBranch?: string;
  /** Tip of the kept branch, so a later `close --delete-branch` can prove it is still this worker's branch. */
  branchSha?: string;
}

/**
 * Remove the worktree (refusing on uncommitted or gitignored output unless `force`) and, if asked, the branch —
 * only when it is merged into the repo's HEAD or has no commits of its own, unless `dropUnmerged`.
 */
export function closeWorktree(w: WorktreeInfo, o: CloseOpts = {}): CloseResult {
  let removed = false;
  if (o.branchOnly) {
    const tip = git(w.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`);
    if (tip.code !== 0) return { worktreeRemoved: false, branchDeleted: false };
    if (tip.out.trim() !== o.branchOnly)
      throw new Error(
        `${w.branch} has moved since this worker was closed (another worker of the same name?); delete it by hand if it is really this one's`,
      );
  } else if (existsSync(w.path)) {
    let state: { dirty: string[]; ignored: string[] };
    try {
      state = unharvested(w);
    } catch (e) {
      if (!o.force) throw new Error(`${(e as Error).message}; pass --force to remove it anyway`);
      state = { dirty: [], ignored: [] };
    }
    const { dirty, ignored } = state;
    if ((dirty.length || ignored.length) && !o.force)
      throw new Error(
        `worktree has unharvested changes: ${[...dirty, ...ignored].slice(0, 6).join(", ")}${ignored.length ? " (includes gitignored files)" : ""}; commit/merge them or pass --force to discard`,
      );
    const r = git(w.repo, "worktree", "remove", "--force", w.path);
    if (r.code !== 0) throw new Error(`git worktree remove failed: ${r.err.trim().slice(-300)}`);
    removed = true;
  }
  git(w.repo, "worktree", "prune");
  let branchDeleted = false;
  if (
    o.deleteBranch &&
    git(w.repo, "show-ref", "--verify", "--quiet", `refs/heads/${w.branch}`).code === 0
  ) {
    const ahead = git(w.repo, "rev-list", "--count", `${w.baseSha}..${w.branch}`);
    const merged = git(w.repo, "merge-base", "--is-ancestor", w.branch, "HEAD").code === 0;
    const safe = merged || (ahead.code === 0 && ahead.out.trim() === "0");
    if (!safe && !o.dropUnmerged) {
      const tip = git(w.repo, "rev-parse", `refs/heads/${w.branch}`).out.trim();
      return {
        worktreeRemoved: removed,
        branchDeleted: false,
        keptBranch: `${ahead.code === 0 ? `${ahead.out.trim()} commit(s) not merged into HEAD` : "cannot verify it is merged"}; use --drop-unmerged to delete it`,
        ...(tip ? { branchSha: tip } : {}),
      };
    }
    branchDeleted = git(w.repo, "branch", "-D", w.branch).code === 0;
  }
  // Whatever is left of the branch is recorded, so a later branch-only close can prove it is still this worker's.
  const tip = branchDeleted ? "" : branchTip(w);
  return { worktreeRemoved: removed, branchDeleted, ...(tip ? { branchSha: tip } : {}) };
}

/** Current tip of the worker's branch, or "" when it does not exist. */
export function branchTip(w: WorktreeInfo): string {
  const r = git(w.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`);
  return r.code === 0 ? r.out.trim() : "";
}

// ---- run ↔ worktree records (events on the agent store) ----

/** The run's open worktree (its last `worktree` event, unless closed since). */
export function worktreeOf(store: AgentStore, runId: string): WorktreeInfo | null {
  let w: WorktreeInfo | null = null;
  for (const ev of store.events(runId, 0, 100000)) {
    if (ev.kind === WORKTREE_CLOSED_EVENT) w = null;
    else if (ev.kind === WORKTREE_EVENT) {
      try {
        w = JSON.parse(ev.data_json) as WorktreeInfo;
      } catch {
        // ignore
      }
    }
  }
  return w;
}

/** The run's last worktree, open or closed. */
export function lastWorktree(store: AgentStore, runId: string): WorktreeInfo | null {
  let w: WorktreeInfo | null = null;
  for (const ev of store.events(runId, 0, 100000)) {
    if (ev.kind !== WORKTREE_EVENT) continue;
    try {
      w = JSON.parse(ev.data_json) as WorktreeInfo;
    } catch {
      // ignore
    }
  }
  return w;
}

/** Branch tip recorded by the run's last close (empty when the branch was deleted or nothing was recorded). */
export function lastClosedTip(store: AgentStore, runId: string): string | undefined {
  let tip: string | undefined;
  for (const ev of store.events(runId, 0, 100000)) {
    if (ev.kind !== WORKTREE_CLOSED_EVENT) continue;
    try {
      tip = (JSON.parse(ev.data_json) as { branchSha?: string }).branchSha || undefined;
    } catch {
      // ignore
    }
  }
  return tip;
}

/** Why a run cannot be continued (its worktree was closed or its cwd is gone), or null. */
export function continueBlocker(store: AgentStore, row: RunRow): string | null {
  const closed = store.events(row.id, 0, 100000).some((e) => e.kind === WORKTREE_CLOSED_EVENT);
  if (closed && !worktreeOf(store, row.id))
    return "its worktree was closed (the path may now belong to another worker); start a new run";
  if (!existsSync(row.cwd)) return `its working directory ${row.cwd} no longer exists`;
  return null;
}
