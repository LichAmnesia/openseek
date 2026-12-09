// Deleted-files guard (OPEN-ISSUES S-2). The no-delete command rule is a regex
// heuristic: a compiled binary or an interpreter with a built path gets past it.
// So when a worker finishes, compare git's view of its cwd with the state at
// dispatch; many new deletions hold the job before the gate. Best effort: only
// tracked files, only git work trees. `backupRef` is the recovery mechanism.
//
// Git cannot say which process deleted a file. Runs sharing a worktree are
// attributed conservatively: every run whose window saw the deletions is held
// and told who else was running, because the guilty run must not pass.

import { spawnSync } from "node:child_process";

export const DEFAULT_MAX_DELETES = 20;
const HOLD_PREFIX = "deleted-files guard:";
/** Runs synchronously on the daemon's tick: a repo this slow is not worth stalling the fleet for. */
const GIT_TIMEOUT_MS = 15_000;
const MAX_LISTED = 200;

export interface DeleteState {
  head: string | null;
  deleted: string[];
}

export interface DeleteVerdict {
  files: string[];
  max: number;
}

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** Paths deleted in the index or work tree, from `git status --porcelain -z --no-renames` (a rename counts: the no-delete rule treats mv the same). */
export function parseDeleted(porcelainZ: string): string[] {
  const out: string[] = [];
  for (const entry of porcelainZ.split("\0")) {
    if (entry.length > 3 && (entry[0] === "D" || entry[1] === "D")) out.push(entry.slice(3));
  }
  return out;
}

/** Current deletions under `cwd`, or null when it is not a git work tree (or git failed). */
export function deleteState(cwd: string): DeleteState | null {
  const status = git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no", "--", "."]);
  if (status === null) return null;
  return { head: git(cwd, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || null, deleted: parseDeleted(status) };
}

/** Taken before a run's worker starts; null = this run is not guarded. */
export function deleteBaseline(cwd: string, maxDeletes: number | undefined): string | null {
  if ((maxDeletes ?? DEFAULT_MAX_DELETES) === 0) return null;
  const s = deleteState(cwd);
  return s ? JSON.stringify(s) : null;
}

/** New deletions since the baseline when there are too many, else null. A commit does not hide them. */
export function checkDeletes(baseJson: string | null | undefined, cwd: string, maxDeletes: number | undefined): DeleteVerdict | null {
  const max = maxDeletes ?? DEFAULT_MAX_DELETES;
  if (!baseJson || max === 0) return null;
  const base = JSON.parse(baseJson) as DeleteState;
  const now = deleteState(cwd);
  if (!now) return null;
  const files = new Set(now.deleted);
  if (base.head && now.head && base.head !== now.head) {
    const committed = git(cwd, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", base.head, now.head, "--", "."]);
    for (const f of (committed ?? "").split("\0")) if (f) files.add(f);
  }
  for (const f of base.deleted) files.delete(f);
  return files.size > max ? { files: [...files].sort(), max } : null;
}

export function deleteHoldReason(v: DeleteVerdict, cwd: string, concurrent: string[], backupRef: string | undefined): string {
  const shown = v.files.slice(0, MAX_LISTED);
  // The list goes last: hold reasons are cut at 8000 chars, and the guidance must survive that.
  return [
    `${HOLD_PREFIX} ${v.files.length} tracked file(s) deleted during this run in ${cwd} (limit ${v.max}).`,
    ...(concurrent.length ? [`Other runs shared this worktree meanwhile and may be the ones that deleted them: ${concurrent.join(", ")}.`] : []),
    "accept = keep the deletions and advance past the stage. resume = keep them and continue with this run's result (gate next). retry = start a fresh worker.",
    backupRef ? `Restore with: git checkout ${backupRef} -- <path>` : "Restore with git; the pipeline has no backupRef, so anything uncommitted is gone.",
    "",
    ...shown.map((f) => `  ${f}`),
    ...(v.files.length > shown.length ? [`  … and ${v.files.length - shown.length} more`] : []),
  ].join("\n");
}

export function isDeleteHold(reason: string | null): boolean {
  return Boolean(reason?.startsWith(HOLD_PREFIX));
}
