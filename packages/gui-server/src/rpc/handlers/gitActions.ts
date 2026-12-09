// git.runStackedAction: the panel's Commit / Push / Create PR button. Each action is a chain
// of phases (branch → commit → push → pr) reported as progress events, ending in one
// `action_finished` with the per-step result and the toast the client shows.
import { git, gitOrThrow } from "./vcs.ts";

type Phase = "branch" | "commit" | "push" | "pr";
type Action = "commit" | "push" | "create_pr" | "commit_push" | "commit_push_pr";

export interface StackedActionInput {
  readonly actionId: string;
  readonly cwd: string;
  readonly action: Action;
  readonly commitMessage?: string;
  readonly featureBranch?: boolean;
  readonly expectedBranch?: string;
  readonly filePaths?: readonly string[];
}

export interface StackedActionOptions {
  /** Writes a message for the staged diff (stat, then a patch excerpt) when the user gave none. */
  readonly commitMessage?: (cwd: string, stagedDiff: string) => Promise<string | null>;
  /** Writes a pull request title and body from the branch's commits and diff stat; null falls back to `--fill`. */
  readonly pullRequest?: (cwd: string, context: string) => Promise<{ title: string; body: string } | null>;
  /** Runs `gh` for pull requests; swapped in tests. */
  readonly gh?: (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
}

const PHASES: Record<Action, Phase[]> = {
  commit: ["commit"],
  push: ["push"],
  create_pr: ["pr"],
  commit_push: ["commit", "push"],
  commit_push_pr: ["commit", "push", "pr"],
};

const LABELS: Record<Phase, string> = {
  branch: "Creating branch",
  commit: "Committing",
  push: "Pushing",
  pr: "Creating pull request",
};

export async function defaultGh(cwd: string, args: readonly string[]) {
  const proc = Bun.spawn(["gh", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** A fallback subject from the staged files: "Update a.ts" or "Update 3 files". */
function summarize(stagedNames: string[]): string {
  if (stagedNames.length === 1) return `Update ${stagedNames[0]!.split("/").pop()}`;
  return `Update ${stagedNames.length} files`;
}

function branchSlug(message: string): string {
  const slug = message
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `openseek/${slug || "changes"}`;
}

export async function* runStackedAction(
  input: StackedActionInput,
  options: StackedActionOptions = {},
): AsyncGenerator<unknown> {
  const { cwd, action, actionId } = input;
  const base = { actionId, cwd, action };
  const phases: Phase[] = [...(input.featureBranch ? (["branch"] as Phase[]) : []), ...PHASES[action]];
  const result = {
    action,
    branch: { status: "skipped_not_requested" } as Record<string, unknown>,
    commit: { status: "skipped_not_requested" } as Record<string, unknown>,
    push: { status: "skipped_not_requested" } as Record<string, unknown>,
    pr: { status: "skipped_not_requested" } as Record<string, unknown>,
  };
  yield { ...base, kind: "action_started", phases };
  let phase: Phase | null = null;
  try {
    const head = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    let branch = head.code === 0 ? head.stdout.trim() : null;
    if (input.expectedBranch && branch !== input.expectedBranch) {
      throw new Error(`The checkout moved to ${branch ?? "a detached HEAD"}; expected ${input.expectedBranch}.`);
    }

    let message = input.commitMessage?.trim() ?? "";
    if (phases.includes("commit")) {
      // Stage first: the message, and a feature branch's name, come from what is staged.
      if (input.filePaths && input.filePaths.length > 0) {
        await gitOrThrow("stage", cwd, ["add", "-A", "--", ...input.filePaths]);
      } else {
        await gitOrThrow("stage", cwd, ["add", "-A"]);
      }
    }
    const staged = (await git(cwd, ["diff", "--cached", "--name-only"])).stdout.split("\n").filter(Boolean);
    if (phases.includes("commit") && message === "" && staged.length > 0) {
      const stat = (await git(cwd, ["diff", "--cached", "--stat"])).stdout;
      const patch = (await git(cwd, ["diff", "--cached", "--no-color"])).stdout.slice(0, 6000);
      message =
        (await options.commitMessage?.(cwd, `${stat}\n${patch}`).catch(() => null))?.trim() || summarize(staged);
    }

    for (const current of phases) {
      phase = current;
      yield { ...base, kind: "phase_started", phase: current, label: LABELS[current] };
      if (current === "branch") {
        const name = branchSlug(message || "changes");
        await gitOrThrow("createBranch", cwd, ["switch", "-c", name]);
        branch = name;
        result.branch = { status: "created", name };
      } else if (current === "commit") {
        if (staged.length === 0) {
          result.commit = { status: "skipped_no_changes" };
          continue;
        }
        await gitOrThrow("commit", cwd, ["commit", "-m", message]);
        const sha = (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        result.commit = { status: "created", commitSha: sha, subject: message.split("\n")[0] };
      } else if (current === "push") {
        if (!branch) throw new Error("Cannot push a detached HEAD.");
        const upstream = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
        if (upstream.code === 0) {
          const ahead = await git(cwd, ["rev-list", "--count", "@{u}..HEAD"]);
          if (ahead.stdout.trim() === "0") {
            result.push = { status: "skipped_up_to_date", branch, upstreamBranch: upstream.stdout.trim() };
            continue;
          }
          await gitOrThrow("push", cwd, ["push"]);
          result.push = { status: "pushed", branch, upstreamBranch: upstream.stdout.trim(), setUpstream: false };
        } else {
          const remote = (await git(cwd, ["remote"])).stdout.split("\n").find(Boolean);
          if (!remote) throw new Error("This repository has no remote to push to.");
          await gitOrThrow("push", cwd, ["push", "-u", remote, branch]);
          result.push = { status: "pushed", branch, upstreamBranch: `${remote}/${branch}`, setUpstream: true };
        }
      } else {
        const gh = options.gh ?? defaultGh;
        const existing = await gh(cwd, ["pr", "view", "--json", "url,number,title,baseRefName,headRefName"]);
        if (existing.code === 0) {
          const pr = JSON.parse(existing.stdout);
          result.pr = {
            status: "opened_existing",
            url: pr.url,
            number: pr.number,
            title: pr.title,
            baseBranch: pr.baseRefName,
            headBranch: pr.headRefName,
          };
          continue;
        }
        const written = options.pullRequest
          ? await pullRequestContext(cwd)
              .then((context) => (context ? options.pullRequest!(cwd, context) : null))
              .catch(() => null)
          : null;
        const created = await gh(
          cwd,
          written && written.title.trim()
            ? ["pr", "create", "--title", written.title.trim(), "--body", written.body.trim()]
            : ["pr", "create", "--fill"],
        );
        if (created.code !== 0) throw new Error(created.stderr.trim() || "gh pr create failed.");
        const url = created.stdout.trim().split("\n").pop() ?? "";
        const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
        result.pr = { status: "created", url, ...(Number.isFinite(number) && number > 0 ? { number } : {}) };
      }
    }
    phase = null;
    yield { ...base, kind: "action_finished", result: { ...result, toast: toastFor(result) } };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    yield {
      ...base,
      kind: "action_failed",
      phase,
      message: message.trim() || "The git action failed.",
      ...(result.branch.status === "created" ? { createdBranch: result.branch.name } : {}),
    };
  }
}

function toastFor(result: Record<string, any>) {
  if (result.pr.status === "created" || result.pr.status === "opened_existing") {
    return {
      title: result.pr.status === "created" ? "Pull request created" : "Pull request already open",
      cta: { kind: "open_pr", label: "View PR", url: String(result.pr.url) },
    };
  }
  if (result.push.status === "pushed") {
    return { title: `Pushed ${result.push.branch}`, cta: { kind: "none" } };
  }
  if (result.commit.status === "created") {
    return {
      title: "Committed",
      description: String(result.commit.subject),
      cta: { kind: "run_action", label: "Push", action: { kind: "push" } },
    };
  }
  if (result.commit.status === "skipped_no_changes") return { title: "Nothing to commit", cta: { kind: "none" } };
  if (result.push.status === "skipped_up_to_date") return { title: "Already up to date", cta: { kind: "none" } };
  return { title: "Done", cta: { kind: "none" } };
}


/** The commits and diff stat this branch adds over its base, for the pull request writer. */
async function pullRequestContext(cwd: string): Promise<string | null> {
  const head = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).stdout.trim();
  const current = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  let base: string | null = null;
  for (const candidate of [head, "origin/main", "origin/master", "main", "master"]) {
    if (!candidate || candidate === current) continue;
    if ((await git(cwd, ["rev-parse", "--verify", "--quiet", candidate])).code === 0) {
      base = candidate;
      break;
    }
  }
  if (!base) return null;
  const log = await git(cwd, ["log", "--no-merges", "--format=- %s%n%b", `${base}..HEAD`]);
  if (log.code !== 0 || !log.stdout.trim()) return null;
  const stat = (await git(cwd, ["diff", "--stat", `${base}...HEAD`])).stdout;
  return `Commits:\n${log.stdout.trim().slice(0, 4000)}\n\nDiff stat:\n${stat.slice(0, 2000)}`;
}
