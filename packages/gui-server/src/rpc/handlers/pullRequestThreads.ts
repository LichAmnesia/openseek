// git.resolvePullRequest and git.preparePullRequestThread: start a thread on a pull request,
// either by checking it out in the project (`local`) or in a worktree of its own (`worktree`).
// A worktree that already has the pull request's branch is reused and moved to its head when
// it can be fast-forwarded.
import { realpathSync } from "node:fs";

import { GitManagerError } from "@openseek-gui/contracts";

import { worktreeFolder } from "../../orch2/worktrees.ts";
import type { PlainHandlers } from "../server.ts";
import { type GhRun, runGhWithInput } from "./pullRequests.ts";
import { git } from "./vcs.ts";

type Json = Record<string, any>;

export interface PullRequestThreadOptions {
  worktreesRoot: string;
  gh?: GhRun;
}

/** `12`, `#12` and pull request URLs name a pull request; anything else is a branch name. */
export function normalizePullRequestReference(reference: string): string {
  const text = reference.trim();
  const hash = /^#(\d+)$/.exec(text);
  if (hash) return hash[1]!;
  const url = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)/.exec(text);
  return url ? text.replace(/(\/pull\/\d+).*$/, "$1") : text;
}

const state = (value: string) => (value === "MERGED" ? "merged" : value === "CLOSED" ? "closed" : "open");

/** The local branch a pull request is checked out on: its head branch, or one named for it from a fork. */
export function pullRequestBranchName(raw: Json, localBranches: ReadonlySet<string>): string {
  if (!raw.isCrossRepository) return raw.headRefName;
  const owner = raw.headRepositoryOwner?.login;
  const preferred = owner ? `${owner}/${raw.headRefName}` : `pr-${raw.number}/${raw.headRefName}`;
  if (!localBranches.has(preferred)) return preferred;
  return `pr-${raw.number}/${raw.headRefName}`;
}

export function pullRequestThreadHandlers(options: PullRequestThreadOptions): PlainHandlers {
  const gh = options.gh ?? runGhWithInput;

  const fail = (operation: string, cwd: string, detail: string): never => {
    throw new GitManagerError({ operation, cwd, detail: detail.trim().split("\n")[0] || `${operation} failed.` });
  };

  const runGit = async (operation: string, cwd: string, args: string[]) => {
    const result = await git(cwd, args);
    if (result.code !== 0) fail(operation, cwd, result.stderr || result.stdout);
    return result.stdout;
  };

  const view = async (cwd: string, reference: string) => {
    const result = await gh(cwd, [
      "pr",
      "view",
      normalizePullRequestReference(reference),
      "--json",
      "number,title,url,baseRefName,headRefName,headRefOid,state,isCrossRepository,headRepositoryOwner",
    ]);
    if (result.code !== 0) fail("resolvePullRequest", cwd, result.stderr || result.stdout);
    return JSON.parse(result.stdout) as Json;
  };

  const resolved = (raw: Json) => ({
    number: raw.number,
    title: String(raw.title ?? "").trim() || `#${raw.number}`,
    url: raw.url,
    baseBranch: raw.baseRefName,
    headBranch: raw.headRefName,
    state: state(raw.state),
  });

  /** The pull request's head commit, fetched from the host's own ref so forks and deleted branches resolve. */
  const fetchHead = async (cwd: string, raw: Json) => {
    const fetched = await git(cwd, ["fetch", "--quiet", "origin", `refs/pull/${raw.number}/head`]);
    if (fetched.code === 0) return (await runGit("preparePullRequestThread", cwd, ["rev-parse", "FETCH_HEAD"])).trim();
    if (raw.headRefOid) {
      const known = await git(cwd, ["cat-file", "-e", `${raw.headRefOid}^{commit}`]);
      if (known.code === 0) return raw.headRefOid as string;
    }
    return fail("preparePullRequestThread", cwd, fetched.stderr || "The pull request head could not be fetched.");
  };

  /** Points a same-repository branch at origin's head branch, so pushes go back to the pull request. */
  const trackUpstream = async (cwd: string, raw: Json, branch: string) => {
    if (raw.isCrossRepository) return;
    const fetched = await git(cwd, ["fetch", "--quiet", "origin", `${raw.headRefName}:refs/remotes/origin/${raw.headRefName}`]);
    if (fetched.code === 0) await git(cwd, ["branch", `--set-upstream-to=origin/${raw.headRefName}`, branch]);
  };

  const worktreeFor = async (cwd: string, branch: string) => {
    const out = await runGit("preparePullRequestThread", cwd, ["worktree", "list", "--porcelain"]);
    for (const block of out.split("\n\n")) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const ref = /^branch (.+)$/m.exec(block)?.[1];
      if (path && ref === `refs/heads/${branch}`) return path;
    }
    return null;
  };

  /** Moves a checkout to the head when that is a fast-forward and nothing is uncommitted. */
  const moveToHead = async (cwd: string, head: string) => {
    const current = (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    if (current === head) return true;
    const dirty = (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim() !== "";
    if (dirty) return false;
    const ancestor = await git(cwd, ["merge-base", "--is-ancestor", "HEAD", head]);
    if (ancestor.code !== 0) return false;
    return (await git(cwd, ["merge", "--ff-only", "--quiet", head])).code === 0;
  };

  return {
    "git.resolvePullRequest": async (payload) => {
      const input = payload as { cwd: string; reference: string };
      return { pullRequest: resolved(await view(input.cwd, input.reference)) };
    },

    "git.preparePullRequestThread": async (payload) => {
      const input = payload as { cwd: string; reference: string; mode: "local" | "worktree" };
      const raw = await view(input.cwd, input.reference);
      const pullRequest = resolved(raw);
      const head = await fetchHead(input.cwd, raw);
      const localBranches = new Set(
        (await runGit("preparePullRequestThread", input.cwd, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]))
          .split("\n")
          .filter(Boolean),
      );
      const branch = pullRequestBranchName(raw, localBranches);

      if (input.mode === "local") {
        const tracked = (await git(input.cwd, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim();
        if (tracked !== "") {
          fail("preparePullRequestThread", input.cwd, `Commit or stash your changes before checking out #${raw.number}.`);
        }
        if (localBranches.has(branch)) {
          await runGit("preparePullRequestThread", input.cwd, ["switch", "--quiet", branch]);
        } else {
          await runGit("preparePullRequestThread", input.cwd, ["switch", "--quiet", "-c", branch, head]);
        }
        await trackUpstream(input.cwd, raw, branch);
        return { pullRequest, branch, worktreePath: null, isOnPullRequestHead: await moveToHead(input.cwd, head) };
      }

      const existing = localBranches.has(branch) ? await worktreeFor(input.cwd, branch) : null;
      if (existing) {
        return { pullRequest, branch, worktreePath: existing, isOnPullRequestHead: await moveToHead(existing, head) };
      }
      const top = (await runGit("preparePullRequestThread", input.cwd, ["rev-parse", "--show-toplevel"])).trim();
      const commonDir = (await runGit("preparePullRequestThread", input.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
      const path = worktreeFolder(options.worktreesRoot, top, branch, commonDir);
      const args = localBranches.has(branch)
        ? ["worktree", "add", "--quiet", path, branch]
        : ["worktree", "add", "--quiet", "-b", branch, path, head];
      await runGit("preparePullRequestThread", input.cwd, args);
      await trackUpstream(path, raw, branch);
      // As `git worktree list` will name it, so a later call finds and reuses this one.
      return {
        pullRequest,
        branch,
        worktreePath: realpathSync(path),
        isOnPullRequestHead: localBranches.has(branch) ? await moveToHead(path, head) : true,
      };
    },
  };
}
