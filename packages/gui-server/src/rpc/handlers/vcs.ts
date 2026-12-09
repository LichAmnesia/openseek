// vcs.* over the git CLI: branch and working-tree status (polled and pushed to subscribers),
// ref listing, switching and creating refs, pull, worktrees, and init.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { GitCommandError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";
import { runStackedAction, type StackedActionInput, type StackedActionOptions } from "./gitActions.ts";

type Json = Record<string, unknown>;

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function git(cwd: string, args: readonly string[]): Promise<GitResult> {
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(["git", ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  } catch (cause) {
    // A folder deleted under a thread (or git missing) fails the spawn itself: report it as git would.
    return { code: 128, stdout: "", stderr: `fatal: cannot run git in ${cwd}: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function failureReason(stderr: string): string | undefined {
  const text = stderr.toLowerCase();
  if (text.includes("not a git repository")) return "not_a_repository";
  if (text.includes("is already checked out") || text.includes("is already used by worktree")) {
    return "branch_checked_out_in_worktree";
  }
  if (/a branch named .* already exists/.test(text)) return "branch_already_exists";
  if (text.includes("already exists")) return "path_already_exists";
  if (text.includes("did not match any") || text.includes("invalid reference")) {
    return "ref_not_found";
  }
  if (text.includes("could not resolve host") || text.includes("unable to access")) {
    return "remote_unreachable";
  }
  if (text.includes("authentication failed") || text.includes("permission denied (publickey)")) {
    return "authentication_failed";
  }
  return undefined;
}

/** Runs git and throws the upstream GitCommandError on a non-zero exit. */
export async function gitOrThrow(operation: string, cwd: string, args: readonly string[]) {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    const reason = failureReason(result.stderr);
    throw new GitCommandError({
      operation,
      command: `git ${args[0] ?? ""}`.trim(),
      cwd,
      argumentCount: args.length,
      exitCode: result.code,
      stderrLength: result.stderr.length,
      ...(reason === undefined ? {} : { reason: reason as never }),
      detail: `git ${args[0] ?? ""} exited with code ${result.code}`,
    });
  }
  return result;
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

export async function defaultBranch(cwd: string): Promise<string | null> {
  const head = await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head.code === 0) return head.stdout.trim().replace(/^origin\//, "");
  for (const candidate of ["main", "master", "trunk"]) {
    const ref = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (ref.code === 0) return candidate;
  }
  return null;
}

const NOT_A_REPO_LOCAL: Json = {
  isRepo: false,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

function countLines(path: string): number {
  try {
    if (statSync(path).size > 1_000_000) return 0;
    const text = readFileSync(path, "utf8");
    if (text.includes("\u0000")) return 0;
    return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch {
    return 0;
  }
}

export async function localStatus(cwd: string, omitFiles = false): Promise<Json> {
  const inside = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (inside.code !== 0) return NOT_A_REPO_LOCAL;
  const root = inside.stdout.trim();
  const [head, remotes, porcelain, numstat, untracked, base] = await Promise.all([
    git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(cwd, ["remote"]),
    git(cwd, ["status", "--porcelain"]),
    git(cwd, ["diff", "--numstat", "HEAD"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "--full-name"]),
    defaultBranch(cwd),
  ]);
  const refName = head.code === 0 ? head.stdout.trim() : null;
  const byPath = new Map<string, { path: string; insertions: number; deletions: number }>();
  for (const line of lines(numstat.code === 0 ? numstat.stdout : "")) {
    const [added, deleted, ...rest] = line.split("\t");
    const path = rest.join("\t");
    byPath.set(path, {
      path,
      insertions: Number.parseInt(added ?? "0", 10) || 0,
      deletions: Number.parseInt(deleted ?? "0", 10) || 0,
    });
  }
  for (const path of lines(untracked.stdout)) {
    if (!byPath.has(path)) byPath.set(path, { path, insertions: countLines(join(root, path)), deletions: 0 });
  }
  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const insertions = files.reduce((sum, file) => sum + file.insertions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return {
    isRepo: true,
    hasPrimaryRemote: lines(remotes.stdout).length > 0,
    isDefaultRef: refName !== null && refName === base,
    refName,
    hasWorkingTreeChanges: lines(porcelain.stdout).length > 0,
    workingTree: {
      rootPath: root,
      files: omitFiles ? [] : files,
      ...(omitFiles ? { filesOmitted: true } : {}),
      fileCount: files.length,
      insertions,
      deletions,
    },
  };
}

export async function remoteStatus(cwd: string): Promise<Json | null> {
  const upstream = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (upstream.code !== 0) {
    const repo = await git(cwd, ["rev-parse", "--git-dir"]);
    if (repo.code !== 0) return null;
    return { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null };
  }
  const counts = await git(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
  return { hasUpstream: true, aheadCount: ahead ?? 0, behindCount: behind ?? 0, pr: null };
}

async function worktreesByBranch(cwd: string): Promise<Map<string, string>> {
  const result = await git(cwd, ["worktree", "list", "--porcelain"]);
  const map = new Map<string, string>();
  let path: string | null = null;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/") && path) {
      map.set(line.slice("branch refs/heads/".length), path);
    }
  }
  return map;
}

export interface VcsOptions {
  /** How often subscribed status is recomputed. */
  readonly pollMs?: number;
  /** Where new managed worktrees go. */
  readonly worktreeRoot?: string;
  /** Commit message writer and `gh` runner for git.runStackedAction. */
  readonly stackedActions?: StackedActionOptions;
}

export function vcsHandlers(options: VcsOptions = {}): PlainHandlers {
  const pollMs = options.pollMs ?? 4000;
  const worktreeRoot = options.worktreeRoot ?? join(homedir(), ".openseek", "worktrees");
  // Per-cwd nudges: a refresh or a mutation recomputes subscribed status at once.
  const nudges = new Map<string, Set<() => void>>();
  const nudge = (cwd: string) => {
    for (const listener of nudges.get(cwd) ?? []) listener();
  };
  const onNudge = (cwd: string, listener: () => void) => {
    const set = nudges.get(cwd) ?? new Set();
    set.add(listener);
    nudges.set(cwd, set);
    return () => set.delete(listener);
  };

  /** Pushes `compute()` whenever its JSON changes, on a poll and on nudges. */
  function watch<A>(
    cwd: string,
    signal: AbortSignal,
    compute: () => Promise<A>,
    toEvents: (next: A, previous: A | undefined) => Json[],
  ) {
    return pushStream<Json>(signal, (push) => {
      let previous: A | undefined;
      let running = false;
      let again = false;
      const tick = async () => {
        if (running) {
          again = true;
          return;
        }
        running = true;
        try {
          do {
            again = false;
            const next = await compute();
            if (signal.aborted) return;
            if (previous === undefined || JSON.stringify(next) !== JSON.stringify(previous)) {
              for (const event of toEvents(next, previous)) push(event);
              previous = next;
            }
          } while (again && !signal.aborted);
        } finally {
          running = false;
        }
      };
      void tick();
      const timer = setInterval(() => void tick(), pollMs);
      const stop = onNudge(cwd, () => void tick());
      return () => {
        clearInterval(timer);
        stop();
      };
    });
  }

  const mutated = async <A>(cwd: string, work: Promise<A>) => {
    try {
      return await work;
    } finally {
      nudge(cwd);
    }
  };

  return {
    subscribeVcsBranch: (input: { cwd: string }, { signal }) =>
      watch(
        input.cwd,
        signal,
        async () => {
          const head = await git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
          if (head.code === 0) return { refName: head.stdout.trim(), isRepo: true };
          const repo = await git(input.cwd, ["rev-parse", "--git-dir"]);
          return { refName: null, isRepo: repo.code === 0 };
        },
        (next) => [next],
      ),

    "vcs.refreshBranch": async (input: { cwd: string }) => nudge(input.cwd),

    subscribeVcsStatus: (
      input: { cwd: string; includeRemote?: boolean; omitWorkingTreeFiles?: boolean },
      { signal },
    ) =>
      watch(
        input.cwd,
        signal,
        async () => ({
          local: await localStatus(input.cwd, input.omitWorkingTreeFiles === true),
          remote: input.includeRemote === false ? null : await remoteStatus(input.cwd),
        }),
        (next, previous) => {
          if (previous === undefined) return [{ _tag: "snapshot", ...next }];
          const events: Json[] = [];
          if (JSON.stringify(next.local) !== JSON.stringify(previous.local)) {
            events.push({ _tag: "localUpdated", local: next.local });
          }
          if (JSON.stringify(next.remote) !== JSON.stringify(previous.remote)) {
            events.push({ _tag: "remoteUpdated", remote: next.remote });
          }
          return events;
        },
      ),

    "vcs.refreshStatus": async (input: { cwd: string; localOnly?: boolean; omitResult?: boolean }) => {
      nudge(input.cwd);
      if (input.omitResult) return { omitted: true };
      const local = await localStatus(input.cwd);
      const remote = (input.localOnly ? null : await remoteStatus(input.cwd)) ?? {
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      };
      return { ...local, ...remote };
    },

    "vcs.listRefs": async (input: {
      cwd: string;
      query?: string;
      cursor?: number;
      refKind?: "all" | "local" | "remote";
      limit?: number;
    }) => {
      const repo = await git(input.cwd, ["rev-parse", "--show-toplevel"]);
      if (repo.code !== 0) {
        return { refs: [], isRepo: false, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 };
      }
      const [refsOut, head, base, worktrees, remotes] = await Promise.all([
        gitOrThrow("listRefs", input.cwd, [
          "for-each-ref",
          "--sort=-committerdate",
          "--format=%(refname)%09%(refname:short)%09%(upstream:short)",
          "refs/heads",
          "refs/remotes",
        ]),
        git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        defaultBranch(input.cwd),
        worktreesByBranch(input.cwd),
        git(input.cwd, ["remote"]),
      ]);
      const current = head.code === 0 ? head.stdout.trim() : null;
      const remoteNames = lines(remotes.stdout);
      const kind = input.refKind ?? "all";
      const tracked = new Set<string>();
      const locals: Json[] = [];
      const remoteRefs: Json[] = [];
      for (const line of lines(refsOut.stdout)) {
        const [full = "", short = "", upstreamRef = ""] = line.split("\t");
        if (full.startsWith("refs/heads/")) {
          if (upstreamRef) tracked.add(upstreamRef);
          locals.push({
            name: short,
            ...(upstreamRef ? { upstreamRef } : {}),
            current: short === current,
            isDefault: short === base,
            worktreePath: worktrees.get(short) ?? null,
          });
        } else if (!full.endsWith("/HEAD")) {
          const remoteName = remoteNames.find((name) => short.startsWith(`${name}/`));
          remoteRefs.push({
            name: short,
            isRemote: true,
            ...(remoteName ? { remoteName } : {}),
            current: false,
            isDefault: remoteName !== undefined && short === `${remoteName}/${base}`,
            worktreePath: null,
          });
        }
      }
      const rank = (ref: Json) => (ref.current ? 0 : ref.isDefault ? 1 : 2);
      locals.sort((a, b) => rank(a) - rank(b));
      let refs = [
        ...(kind === "remote" ? [] : locals),
        ...(kind === "local" ? [] : remoteRefs.filter((ref) => !tracked.has(String(ref.name)))),
      ];
      const query = input.query?.trim().toLowerCase();
      if (query) refs = refs.filter((ref) => String(ref.name).toLowerCase().includes(query));
      const start = input.cursor ?? 0;
      const limit = input.limit ?? 100;
      const page = refs.slice(start, start + limit);
      return {
        isAtRepositoryRoot: repo.stdout.trim() === realpathSync(input.cwd),
        refs: page,
        isRepo: true,
        hasPrimaryRemote: remoteNames.length > 0,
        nextCursor: start + limit < refs.length ? start + limit : null,
        totalCount: refs.length,
      };
    },

    "vcs.switchRef": async (input: { cwd: string; refName: string }) =>
      mutated(
        input.cwd,
        (async () => {
          const direct = await git(input.cwd, ["switch", input.refName]);
          if (direct.code !== 0) {
            const remotes = lines((await git(input.cwd, ["remote"])).stdout);
            const remote = remotes.find((name) => input.refName.startsWith(`${name}/`));
            if (!remote) await gitOrThrow("switchRef", input.cwd, ["switch", input.refName]);
            else await gitOrThrow("switchRef", input.cwd, ["switch", "--track", input.refName]);
          }
          const head = await git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
          return { refName: head.code === 0 ? head.stdout.trim() : null };
        })(),
      ),

    "vcs.createRef": async (input: { cwd: string; refName: string; switchRef?: boolean }) =>
      mutated(
        input.cwd,
        (async () => {
          await gitOrThrow(
            "createRef",
            input.cwd,
            input.switchRef ? ["switch", "-c", input.refName] : ["branch", input.refName],
          );
          return { refName: input.refName };
        })(),
      ),

    "vcs.pull": async (input: { cwd: string }) =>
      mutated(
        input.cwd,
        (async () => {
          const head = await gitOrThrow("pull", input.cwd, ["symbolic-ref", "--short", "HEAD"]);
          const upstream = await git(input.cwd, ["rev-parse", "--abbrev-ref", "@{u}"]);
          const result = await gitOrThrow("pull", input.cwd, ["pull", "--ff-only"]);
          return {
            status: /already up.to.date/i.test(result.stdout) ? "skipped_up_to_date" : "pulled",
            refName: head.stdout.trim(),
            upstreamRef: upstream.code === 0 ? upstream.stdout.trim() : null,
          };
        })(),
      ),

    "vcs.createWorktree": async (input: {
      cwd: string;
      refName: string;
      newRefName?: string;
      baseRefName?: string;
    }) =>
      mutated(
        input.cwd,
        (async () => {
          const top = await gitOrThrow("createWorktree", input.cwd, ["rev-parse", "--show-toplevel"]);
          const branch = input.newRefName ?? input.refName;
          const parent = join(worktreeRoot, basename(top.stdout.trim()));
          mkdirSync(parent, { recursive: true });
          // Git reports worktrees by their real path; matching it keeps listRefs consistent.
          const path = join(realpathSync(parent), branch.replaceAll("/", "-"));
          if (existsSync(path)) {
            throw new GitCommandError({
              operation: "createWorktree",
              command: "git worktree",
              cwd: input.cwd,
              reason: "path_already_exists" as never,
              detail: `worktree path already exists: ${path}`,
            });
          }
          const args = input.newRefName
            ? ["worktree", "add", "-b", input.newRefName, path, input.baseRefName ?? input.refName]
            : ["worktree", "add", path, input.refName];
          await gitOrThrow("createWorktree", input.cwd, args);
          return { worktree: { path, refName: branch } };
        })(),
      ),

    "vcs.removeWorktree": async (input: { cwd: string; path: string; force?: boolean }) =>
      mutated(
        input.cwd,
        gitOrThrow("removeWorktree", input.cwd, [
          "worktree",
          "remove",
          ...(input.force ? ["--force"] : []),
          input.path,
        ]).then(() => undefined),
      ),

    "git.runStackedAction": (input: StackedActionInput) =>
      (async function* () {
        try {
          yield* runStackedAction(input, options.stackedActions);
        } finally {
          nudge(input.cwd);
        }
      })(),

    "vcs.init": async (input: { cwd: string }) =>
      mutated(input.cwd, gitOrThrow("init", input.cwd, ["init"]).then(() => undefined)),
  } as PlainHandlers;
}
