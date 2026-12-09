// New-worktree launches: a branch from the base ref (optionally fetched from origin first), checked
// out with `git worktree add` under the worktrees folder, with each step published as a
// WorktreeSetupSnapshot for subscribeWorktreeSetup. Temporary `openseek/<hex>` branches are renamed
// after the first message once a name is generated, as upstream does.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { buildTemporaryWorktreeBranchName } from "@openseek-gui/shared/git";
import { git } from "../rpc/handlers/vcs.ts";

type StageId = "fetch" | "checkout" | "submodules" | "setup-script" | "agent";
type StageStatus = "pending" | "running" | "done" | "skipped" | "warning" | "failed";

interface Stage {
  id: StageId;
  status: StageStatus;
  startedAt: string | null;
  endedAt: string | null;
  percent: number | null;
  detail: string | null;
  tail: string[];
}

export interface WorktreeSetupSnapshot {
  threadId: string;
  phase: "running" | "done" | "failed" | "cancelled";
  startedAt: string;
  endedAt: string | null;
  branch: string | null;
  baseRef: string | null;
  worktreePath: string | null;
  setupScript: null;
  stages: Stage[];
  error: string | null;
  sequence: number;
  attemptId: string;
}

const now = () => new Date().toISOString();
const clamp = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The worktree folder for a branch: stable per repository and branch, never reusing a taken one. */
export function worktreeFolder(root: string, repoRoot: string, branch: string, commonDir: string): string {
  let prefix = "";
  for (const character of branch.replace(/\//g, "-")) {
    if (Buffer.byteLength(prefix + character) > 23) break;
    prefix += character;
  }
  const hash = createHash("sha256").update(`${commonDir}\0${branch}`).digest("hex").slice(0, 16);
  const base = join(root, basename(resolve(repoRoot)), `${prefix}-${hash}`);
  let candidate = base;
  for (let suffix = 2; existsSync(candidate); suffix++) candidate = `${base}-${suffix}`;
  return candidate;
}

/** A git branch name from a model's suggestion, or null when nothing usable is left. */
export function sanitizeBranchName(text: string): string | null {
  const name = text
    .trim()
    .split("\n")[0]!
    .replace(/^["'`]|["'`]$/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/._-]+/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-/.]+|[-/.]+$/g, "")
    .replace(/\.lock$/, "")
    .slice(0, 60)
    .replace(/[-/.]+$/g, "");
  return name.length >= 2 ? name : null;
}

export interface WorktreeRequest {
  threadId: string;
  workspaceRoot: string;
  baseRef: string;
  branch?: string;
  startFromOrigin?: boolean;
}

export class WorktreeSetupTracker {
  private readonly snapshots = new Map<string, WorktreeSetupSnapshot>();
  private readonly listeners = new Map<string, Set<(snapshot: WorktreeSetupSnapshot) => void>>();
  private readonly aborts = new Map<string, AbortController>();

  constructor(readonly worktreesRoot: string) {}

  get(threadId: string) {
    return this.snapshots.get(threadId) ?? null;
  }

  subscribe(threadId: string, listener: (snapshot: WorktreeSetupSnapshot) => void) {
    const set = this.listeners.get(threadId) ?? new Set();
    set.add(listener);
    this.listeners.set(threadId, set);
    return () => {
      set.delete(listener);
    };
  }

  cancel(threadId: string) {
    const snapshot = this.snapshots.get(threadId);
    if (!snapshot || snapshot.phase !== "running") return false;
    this.aborts.get(threadId)?.abort();
    return true;
  }

  private publish(threadId: string, change: (snapshot: WorktreeSetupSnapshot) => WorktreeSetupSnapshot) {
    const current = this.snapshots.get(threadId);
    if (!current) return;
    const next = { ...change(current), sequence: current.sequence + 1 };
    this.snapshots.set(threadId, next);
    for (const listener of this.listeners.get(threadId) ?? []) listener(next);
  }

  private stage(threadId: string, id: StageId, status: StageStatus, detail?: string) {
    this.publish(threadId, (snapshot) => ({
      ...snapshot,
      stages: snapshot.stages.map((stage) =>
        stage.id !== id
          ? stage
          : {
              ...stage,
              status,
              startedAt: stage.startedAt ?? (status === "running" ? now() : null),
              endedAt: status === "running" || status === "pending" ? null : now(),
              ...(detail === undefined ? {} : { detail: clamp(detail, 200) }),
            },
      ),
    }));
  }

  /** Marks the last stage once the agent's thread exists. */
  finish(threadId: string) {
    this.stage(threadId, "agent", "done");
    this.publish(threadId, (snapshot) => ({ ...snapshot, phase: "done", endedAt: now() }));
  }

  /** Creates the branch and worktree; throws with a readable message when git refuses. */
  async create(request: WorktreeRequest): Promise<{ worktreePath: string; branch: string }> {
    const { threadId, workspaceRoot } = request;
    const branch =
      request.branch ?? buildTemporaryWorktreeBranchName(() => crypto.randomUUID().replaceAll("-", ""));
    const controller = new AbortController();
    this.aborts.set(threadId, controller);
    const stages: Stage[] = (["fetch", "checkout", "submodules", "setup-script", "agent"] as const).map((id) => ({
      id,
      status: "pending",
      startedAt: null,
      endedAt: null,
      percent: null,
      detail: null,
      tail: [],
    }));
    this.snapshots.set(threadId, {
      threadId,
      phase: "running",
      startedAt: now(),
      endedAt: null,
      branch,
      baseRef: request.baseRef,
      worktreePath: null,
      setupScript: null,
      stages,
      error: null,
      sequence: 0,
      attemptId: crypto.randomUUID(),
    });
    const fail = (message: string): never => {
      const cancelled = controller.signal.aborted;
      this.publish(threadId, (snapshot) => ({
        ...snapshot,
        phase: cancelled ? "cancelled" : "failed",
        endedAt: now(),
        error: cancelled ? null : clamp(message, 1000),
        stages: snapshot.stages.map((stage) =>
          stage.status === "running" ? { ...stage, status: cancelled ? "skipped" : "failed", endedAt: now() } : stage,
        ),
      }));
      throw new Error(cancelled ? "Worktree setup was cancelled." : message);
    };
    const step = async (args: string[], cwd = workspaceRoot) => {
      if (controller.signal.aborted) fail("Worktree setup was cancelled.");
      const result = await git(cwd, args);
      if (result.code !== 0) fail(result.stderr.trim() || `git ${args[0]} failed.`);
      return result.stdout.trim();
    };

    let startRef = request.baseRef;
    // A repository that was never pushed has no origin to start from: use the local branch.
    const hasOrigin = request.startFromOrigin && (await git(workspaceRoot, ["remote", "get-url", "origin"])).code === 0;
    if (hasOrigin) {
      this.stage(threadId, "fetch", "running", `origin/${request.baseRef}`);
      await step(["fetch", "origin", request.baseRef]);
      startRef = `origin/${request.baseRef}`;
      this.stage(threadId, "fetch", "done");
    } else {
      this.stage(threadId, "fetch", "skipped");
    }

    this.stage(threadId, "checkout", "running");
    const commonDir = resolve(workspaceRoot, await step(["rev-parse", "--git-common-dir"]));
    mkdirSync(this.worktreesRoot, { recursive: true });
    const worktreePath = worktreeFolder(this.worktreesRoot, workspaceRoot, branch, commonDir);
    await step(["branch", "--no-track", branch, startRef]);
    const added = await git(workspaceRoot, ["worktree", "add", worktreePath, branch]);
    if (added.code !== 0) {
      await git(workspaceRoot, ["branch", "-D", branch]);
      fail(added.stderr.trim() || "git worktree add failed.");
    }
    this.publish(threadId, (snapshot) => ({ ...snapshot, worktreePath }));
    this.stage(threadId, "checkout", "done");

    const hasSubmodules = existsSync(join(worktreePath, ".gitmodules"));
    if (hasSubmodules) {
      this.stage(threadId, "submodules", "running");
      const result = await git(worktreePath, ["submodule", "update", "--init", "--recursive"]);
      this.stage(threadId, "submodules", result.code === 0 ? "done" : "warning", result.code === 0 ? undefined : clamp(result.stderr.trim(), 200));
    } else {
      this.stage(threadId, "submodules", "skipped", "none");
    }
    this.stage(threadId, "setup-script", "skipped");
    this.stage(threadId, "agent", "running");
    this.aborts.delete(threadId);
    return { worktreePath, branch };
  }

  /** Records a failure that happened after the worktree existed, such as the thread create. */
  failAgent(threadId: string, message: string) {
    this.stage(threadId, "agent", "failed", message);
    this.publish(threadId, (snapshot) => ({ ...snapshot, phase: "failed", endedAt: now(), error: clamp(message, 1000) }));
  }
}

/** Renames a temporary branch in its worktree; returns the new name or null when git refused. */
export async function renameWorktreeBranch(worktreePath: string, from: string, suggestion: string): Promise<string | null> {
  const base = sanitizeBranchName(suggestion);
  if (!base) return null;
  for (let suffix = 1; suffix < 10; suffix++) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    const taken = await git(worktreePath, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    if (taken.code === 0) continue;
    const renamed = await git(worktreePath, ["branch", "-m", from, name]);
    return renamed.code === 0 ? name : null;
  }
  return null;
}
