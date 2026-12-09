// pullRequests.*: GitHub pull requests for the projects whose origin is on github.com, read and
// changed through the `gh` CLI and its own sign-in. Reads are cached briefly and shared; every
// change clears the cache and bumps the refresh revision subscribers watch.
import { PullRequestOperationError, PullRequestUnavailableError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";
import {
  ACTIVITY_QUERY,
  GH_PR_LIST_FIELDS,
  GH_PR_VIEW_FIELDS,
  GITHUB_ACTIONS,
  GITHUB_CAPABILITIES,
  type ProjectRef,
  REACTIONS,
  activityFrom,
  actor,
  check,
  checksState,
  fileKind,
  labels,
  listEntry,
  mergeability,
  prState,
  reviewDecision,
} from "./github/mapping.ts";
import { parseReviewGuide, reviewGuidePrompt } from "./github/reviewGuide.ts";
import { git } from "./vcs.ts";
import { repositorySlug } from "./sourceControl.ts";

type Json = Record<string, any>;
export type GhRun = (
  cwd: string,
  args: readonly string[],
  input?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export async function runGhWithInput(cwd: string, args: readonly string[], input?: string) {
  try {
    const proc = Bun.spawn(["gh", ...args], {
      cwd,
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export interface ThreadRef {
  id: string;
  projectId: string;
  title: string;
  branch: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
}

export interface PullRequestOptions {
  projects: () => ProjectRef[];
  threads?: () => ThreadRef[];
  gh?: GhRun;
  /** How long reads are shared before asking GitHub again. */
  cacheMs?: number;
  /** Writes review guides; without it the guide stays empty. */
  reviewGuide?: {
    complete: (prompt: string, signal: AbortSignal) => Promise<string | null>;
    modelSelection: Json;
  };
}

interface Ref {
  projectId: string;
  repository: string;
  number: number;
  host?: string;
}

const MAX_PATCH_BYTES = 3 * 1024 * 1024;

export function createPullRequests(options: PullRequestOptions) {
  const gh = options.gh ?? runGhWithInput;
  const cacheMs = options.cacheMs ?? 20_000;
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const repoOf = new Map<string, Promise<string | null>>();
  const listeners = new Set<(event: Json) => void>();
  let revision = 0;

  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    return value;
  };

  const refresh = (reason: string, reference?: Ref) => {
    cache.clear();
    revision += 1;
    const event = {
      revision,
      reason,
      ...(reference
        ? {
            scope: {
              projectId: reference.projectId,
              repositories: [{ host: "github.com", repository: reference.repository }],
              reference: { projectId: reference.projectId, repository: reference.repository, number: reference.number },
            },
          }
        : {}),
    };
    for (const listener of listeners) listener(event);
  };

  const failure = (operation: string, stderr: string): never => {
    const text = stderr.trim();
    if (/executable file not found|ENOENT|command not found|No such file/i.test(text)) {
      throw new PullRequestUnavailableError({
        reason: "cli-missing",
        provider: "github" as never,
        requirement: "Install the GitHub CLI (gh) to read pull requests.",
      });
    }
    if (/gh auth login|not logged in|authentication/i.test(text)) {
      throw new PullRequestUnavailableError({
        reason: "cli-unauthenticated",
        provider: "github" as never,
        requirement: "Run `gh auth login` to read pull requests.",
      });
    }
    throw new PullRequestOperationError({
      operation,
      detail: text.split("\n")[0] || `gh failed in ${operation}.`,
      ...(/Could not resolve|not found|404/i.test(text) ? { reason: "not-found" as const } : {}),
    });
  };

  const run = async (operation: string, cwd: string, args: string[], input?: string) => {
    const result = await gh(cwd, args, input);
    if (result.code !== 0) failure(operation, result.stderr || result.stdout);
    return result.stdout;
  };
  const runJson = async <T = Json>(operation: string, cwd: string, args: string[], input?: string) =>
    JSON.parse((await run(operation, cwd, args, input)) || "null") as T;

  const graphql = (operation: string, cwd: string, query: string, variables: Record<string, string | number>) =>
    runJson(operation, cwd, [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      ...Object.entries(variables).flatMap(([key, value]) => [typeof value === "number" ? "-F" : "-f", `${key}=${value}`]),
    ]).then((result: Json) => result.data as Json);

  const viewer = () =>
    cached("viewer", async () => {
      const result = await gh(process.cwd(), ["api", "user", "--jq", ".login"]);
      return result.code === 0 ? result.stdout.trim() || null : null;
    });

  const project = (projectId: string) => {
    const found = options.projects().find((p) => p.id === projectId);
    if (!found) {
      throw new PullRequestUnavailableError({ reason: "repository-without-project", provider: "github" as never });
    }
    return found;
  };

  const githubRepository = (p: ProjectRef) => {
    let pending = repoOf.get(p.workspaceRoot);
    if (!pending) {
      pending = git(p.workspaceRoot, ["remote", "get-url", "origin"]).then((result) => {
        const url = result.stdout.trim();
        return result.code === 0 && /github\.com[/:]/.test(url) ? repositorySlug(url) : null;
      });
      repoOf.set(p.workspaceRoot, pending);
    }
    return pending;
  };

  const target = (ref: Ref) => {
    const p = project(ref.projectId);
    return { p, cwd: p.workspaceRoot, R: ["-R", ref.repository], n: String(ref.number) };
  };

  const view = (ref: Ref) =>
    cached(`view:${ref.repository}#${ref.number}`, async () => {
      const { cwd, R, n } = target(ref);
      return runJson("detail", cwd, ["pr", "view", n, ...R, "--json", GH_PR_VIEW_FIELDS]);
    });

  const mergeSettings = (cwd: string, repository: string) =>
    cached(`repo:${repository}`, async () => {
      const result = await gh(cwd, ["repo", "view", repository, "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,visibility"]);
      if (result.code !== 0) return { merge: true, squash: true, rebase: true, visibility: undefined };
      const raw = JSON.parse(result.stdout) as Json;
      return {
        merge: raw.mergeCommitAllowed !== false,
        squash: raw.squashMergeAllowed !== false,
        rebase: raw.rebaseMergeAllowed !== false,
        visibility: raw.visibility === "PUBLIC" ? "public" : raw.visibility ? "private" : undefined,
      };
    });

  const summaryOf = (ref: Ref, raw: Json) => {
    const decision = reviewDecision(raw.reviewDecision);
    const checks = checksState(raw.statusCheckRollup);
    return {
      provider: "github",
      projectId: ref.projectId,
      repository: ref.repository,
      number: raw.number,
      title: raw.title || `#${raw.number}`,
      url: raw.url,
      state: prState(raw.state),
      isDraft: raw.isDraft === true,
      headBranch: raw.headRefName,
      baseBranch: raw.baseRefName,
      closedAt: raw.closedAt ?? null,
      mergedAt: raw.mergedAt ?? null,
      updatedAt: raw.updatedAt,
      observedAt: Date.now(),
      author: actor(raw.author),
      additions: raw.additions ?? 0,
      deletions: raw.deletions ?? 0,
      changedFiles: raw.changedFiles ?? 0,
      reviewDecision: decision ?? null,
      checksState: checks ?? null,
      mergeability: mergeability(raw.mergeable),
      stack: null,
      ...(raw.headRefOid ? { headSha: raw.headRefOid } : {}),
      autoMergeEnabled: raw.autoMergeRequest != null,
      ...(raw.autoMergeRequest?.mergeMethod ? { autoMergeMethod: String(raw.autoMergeRequest.mergeMethod).toLowerCase() } : {}),
    };
  };

  const activityOf = (ref: Ref) =>
    cached(`activity:${ref.repository}#${ref.number}`, async () => {
      const { cwd } = target(ref);
      const [owner, name] = ref.repository.split("/");
      return activityFrom(await graphql("activity", cwd, ACTIVITY_QUERY, { owner: owner!, name: name!, number: ref.number }));
    });

  // Review guides by pull request, for the head they were written against.
  const guides = new Map<string, { guide: Json | null; run: Json | null }>();
  const guideKey = (ref: Ref) => `${ref.repository}#${ref.number}`;
  const guideResult = async (ref: Ref) => {
    const raw = (await view(ref)) as Json;
    const entry = guides.get(guideKey(ref));
    return { guide: entry?.guide ?? null, run: entry?.run ?? null, currentHeadSha: raw.headRefOid ?? null };
  };
  const generateGuide = async (ref: Ref) => {
    const writer = options.reviewGuide;
    const raw = (await view(ref)) as Json;
    const headSha = raw.headRefOid as string;
    const key = guideKey(ref);
    const previous = guides.get(key);
    if (!writer) {
      throw new PullRequestOperationError({ operation: "generateReviewGuide", detail: "No model is set up to write review guides." });
    }
    if (previous?.run?._tag === "Running" && previous.run.headSha === headSha) return guideResult(ref);
    guides.set(key, { guide: previous?.guide ?? null, run: { _tag: "Running", headSha, startedAt: new Date().toISOString() } });
    void (async () => {
      let outcome: { guide: Json | null; run: Json | null };
      try {
        const { cwd, R, n } = target(ref);
        const patch = await run("generateReviewGuide", cwd, ["pr", "diff", n, ...R]);
        const reply = await writer.complete(reviewGuidePrompt(raw.title ?? "", raw.body ?? "", patch), AbortSignal.timeout(180_000));
        const stops = reply ? parseReviewGuide(reply) : null;
        if (!stops) throw new Error("The model's guide could not be read.");
        outcome = {
          guide: { headSha, generatedAt: new Date().toISOString(), modelSelection: writer.modelSelection, stops },
          run: null,
        };
      } catch (error) {
        outcome = {
          guide: previous?.guide ?? null,
          run: {
            _tag: "Failed",
            headSha,
            failedAt: new Date().toISOString(),
            detail: (error instanceof Error ? error.message : String(error)).trim() || "The review guide failed.",
          },
        };
      }
      guides.set(key, outcome);
      refresh("mutation", ref);
    })();
    return guideResult(ref);
  };

  const nodeId = async (ref: Ref) => ((await view(ref)) as Json).id as string;

  const searchTerms = (input: Json) => {
    const terms: string[] = [];
    if (input.involvement === "reviewing") terms.push("review-requested:@me");
    const f = (input.filters ?? {}) as Json;
    if (f.draft === "only") terms.push("draft:true");
    if (f.draft === "hide") terms.push("draft:false");
    if (f.review === "approved") terms.push("review:approved");
    if (f.review === "changes-requested") terms.push("review:changes_requested");
    if (f.review === "review-required") terms.push("review:required");
    if (f.review === "none") terms.push("review:none");
    if (f.checks === "passing") terms.push("status:success");
    if (f.checks === "failing") terms.push("status:failure");
    for (const group of (f.labels ?? []) as string[][]) {
      terms.push(`label:${group.map((l) => JSON.stringify(l)).join(",")}`);
    }
    for (const label of (f.excludedLabels ?? []) as string[]) terms.push(`-label:${JSON.stringify(label)}`);
    if (typeof input.query === "string") terms.push(input.query);
    return terms.join(" ");
  };

  const scopedProjects = (input: Json) => {
    const all = options.projects();
    if (typeof input.projectId === "string") return all.filter((p) => p.id === input.projectId);
    if (Array.isArray(input.projectIds)) return all.filter((p) => (input.projectIds as string[]).includes(p.id));
    return all;
  };

  const githubProjects = async (input: Json) => {
    const out: Array<{ p: ProjectRef; repository: string }> = [];
    for (const p of scopedProjects(input)) {
      const repository = await githubRepository(p);
      if (repository) out.push({ p, repository });
    }
    // One listing per repository, however many projects share it.
    const seen = new Set<string>();
    return out.filter(({ repository }) => !seen.has(repository) && seen.add(repository));
  };

  const list = async (input: Json) => {
    const [targets, login] = await Promise.all([githubProjects(input), viewer()]);
    const limit = Math.min(Number(input.limit ?? 50), 200);
    const entries: Json[] = [];
    const errors: Json[] = [];
    let truncated = false;
    await Promise.all(
      targets.map(async ({ p, repository }) => {
        const author = input.filters?.author
          ? String(input.filters.author).replace(/^@?me$/i, "@me")
          : input.involvement === "authored"
            ? "@me"
            : undefined;
        const search = searchTerms(input);
        const args = [
          "pr",
          "list",
          "-R",
          repository,
          "--state",
          input.state ?? "open",
          "--limit",
          String(limit),
          "--json",
          GH_PR_LIST_FIELDS,
          ...(author ? ["--author", author] : []),
          ...(search ? ["--search", search] : []),
        ];
        try {
          const rows = await cached(`list:${args.join(" ")}`, () => runJson<Json[]>("list", p.workspaceRoot, args));
          if (rows.length >= limit) truncated = true;
          for (const row of rows) entries.push(listEntry(row, p, repository, login));
        } catch (error) {
          if (error instanceof PullRequestUnavailableError) throw error;
          errors.push({
            projectId: p.id,
            projectTitle: p.title,
            message: (error as { detail?: string }).detail ?? String(error),
          });
        }
      }),
    );
    entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return {
      viewers: login ? { "github.com": login } : {},
      providers:
        targets.length === 0
          ? []
          : [
              {
                host: "github.com",
                kind: "github",
                searchesOnHost: true,
                actions: [...GITHUB_ACTIONS],
                projectCount: targets.length,
                projectIds: targets.map(({ p }) => p.id),
                configured: login !== null,
                detail: login === null ? "Run `gh auth login` to sign in to GitHub." : null,
              },
            ],
      entries,
      errors,
      truncated,
      nextCursors: {},
    };
  };

  const detail = async (ref: Ref) => {
    const { p, cwd } = target(ref);
    const [raw, settings, login] = await Promise.all([view(ref) as Promise<Json>, mergeSettings(cwd, ref.repository), viewer()]);
    const reviewers = [
      ...(raw.reviewRequests ?? []).map((r: Json) => actor(r.login ? r : { login: r.slug ?? r.name })),
      ...(raw.latestReviews ?? []).map((r: Json) => actor(r.author)),
    ].filter((a, i, all) => a !== null && all.findIndex((b) => b?.login === a.login) === i);
    const behind = raw.mergeStateStatus === "BEHIND";
    return {
      provider: "github",
      capabilities: GITHUB_CAPABILITIES,
      viewerPermissions: {
        actions: [...GITHUB_ACTIONS],
        comment: true,
        resolve: true,
        verdicts: raw.author?.login === login ? ["comment"] : ["comment", "approve", "request-changes"],
        requestReviewers: true,
        updateMethods: ["merge", "rebase"],
        labels: true,
        editChangeRequest: true,
        maintainerEdits: raw.author?.login === login,
      },
      projectId: ref.projectId,
      projectTitle: p.title,
      workspaceRoot: p.workspaceRoot,
      repository: ref.repository,
      number: raw.number,
      title: raw.title || `#${raw.number}`,
      body: raw.body ?? "",
      url: raw.url,
      author: actor(raw.author),
      state: prState(raw.state),
      isDraft: raw.isDraft === true,
      mergeability: mergeability(raw.mergeable),
      additions: raw.additions ?? 0,
      deletions: raw.deletions ?? 0,
      changedFiles: raw.changedFiles ?? 0,
      headBranch: raw.headRefName,
      headRepositoryNameWithOwner:
        raw.headRepositoryOwner?.login && raw.headRepository?.name
          ? `${raw.headRepositoryOwner.login}/${raw.headRepository.name}`
          : null,
      ...(raw.headRefOid ? { headSha: raw.headRefOid } : {}),
      baseBranch: raw.baseRefName,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      observedAt: Date.now(),
      mergedAt: raw.mergedAt ?? null,
      ...(raw.mergeCommit?.oid ? { mergeCommitSha: raw.mergeCommit.oid } : {}),
      ...(actor(raw.mergedBy) ? { mergedBy: actor(raw.mergedBy) } : {}),
      closedAt: raw.closedAt ?? null,
      reviewers,
      labels: labels(raw.labels),
      checks: (raw.statusCheckRollup ?? []).map(check),
      mergeCapabilities: { merge: settings.merge, squash: settings.squash, rebase: settings.rebase },
      ...(login ? { viewer: login } : {}),
      baseComparison: behind ? "behind" : raw.mergeStateStatus === "UNKNOWN" ? "unknown" : "up-to-date",
      autoMergeEnabled: raw.autoMergeRequest != null,
      ...(raw.autoMergeRequest?.mergeMethod ? { autoMergeMethod: String(raw.autoMergeRequest.mergeMethod).toLowerCase() } : {}),
      ...(typeof raw.maintainerCanModify === "boolean" ? { maintainerCanModify: raw.maintainerCanModify } : {}),
      ...(settings.visibility ? { visibility: settings.visibility } : {}),
    };
  };

  const filesOf = (ref: Ref) =>
    cached(`files:${ref.repository}#${ref.number}`, async () => {
      const { cwd } = target(ref);
      const [owner, name] = ref.repository.split("/");
      const data = await graphql(
        "files",
        cwd,
        `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
          files(first:100){totalCount nodes{path additions deletions viewerViewedState}}}}}`,
        { owner: owner!, name: name!, number: ref.number },
      );
      return data.repository.pullRequest.files as { totalCount: number; nodes: Json[] };
    });

  const rawFile = async (cwd: string, repository: string, path: string, sha: string) => {
    const result = await gh(cwd, [
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
    ]);
    return result.code === 0 ? result.stdout : "";
  };

  const reviewEvent = { comment: "COMMENT", approve: "APPROVE", "request-changes": "REQUEST_CHANGES" } as Record<string, string>;
  const position = (p: Json) =>
    p.kind === "added"
      ? { line: p.newLine, side: "RIGHT" }
      : p.kind === "deleted"
        ? { line: p.oldLine, side: "LEFT" }
        : p.side === "left"
          ? { line: p.oldLine, side: "LEFT" }
          : { line: p.newLine, side: "RIGHT" };

  const mutate = async <T>(reason: string, ref: Ref, work: () => Promise<T>) => {
    try {
      return await work();
    } finally {
      refresh(reason, ref);
    }
  };

  const action = async (input: Json) => {
    const ref = input as Ref;
    const { cwd, R, n } = target(ref);
    const method = input.mergeMethod ?? "merge";
    const headGuard = input.expectedHeadSha ? ["--match-head-commit", input.expectedHeadSha] : [];
    const commands: Record<string, () => Promise<unknown>> = {
      merge: () => run("merge", cwd, ["pr", "merge", n, ...R, `--${method === "fast-forward" ? "rebase" : method}`, ...headGuard]),
      ready: () => run("ready", cwd, ["pr", "ready", n, ...R]),
      draft: () => run("draft", cwd, ["pr", "ready", n, ...R, "--undo"]),
      close: () => run("close", cwd, ["pr", "close", n, ...R]),
      reopen: () => run("reopen", cwd, ["pr", "reopen", n, ...R]),
      "delete-branch": async () => {
        const raw = (await view(ref)) as Json;
        return run("delete-branch", cwd, ["api", "-X", "DELETE", `repos/${ref.repository}/git/refs/heads/${raw.headRefName}`]);
      },
      "update-branch": () =>
        run("update-branch", cwd, ["pr", "update-branch", n, ...R, ...(input.updateMethod === "rebase" ? ["--rebase"] : [])]),
      "enable-auto-merge": () => run("enable-auto-merge", cwd, ["pr", "merge", n, ...R, "--auto", `--${method === "fast-forward" ? "rebase" : method}`]),
      "disable-auto-merge": () => run("disable-auto-merge", cwd, ["pr", "merge", n, ...R, "--disable-auto"]),
    };
    const command = commands[input.action as string];
    if (!command) {
      throw new PullRequestOperationError({ operation: "runAction", detail: `${input.action} isn't available for GitHub here yet.` });
    }
    await mutate("mutation", ref, command);
    if (input.replyWithSummary === true) return summaryOf(ref, (await view(ref)) as Json);
    return undefined;
  };

  return {
    refresh,
    /** POST /api/pull-requests/diff */
    async diff(input: Json) {
      const ref = input as Ref;
      const { cwd, R, n } = target(ref);
      const patch =
        typeof input.commit === "string"
          ? await run("diff", cwd, ["api", "-H", "Accept: application/vnd.github.diff", `repos/${ref.repository}/commits/${input.commit}`])
          : await cached(`diff:${ref.repository}#${ref.number}`, () => run("diff", cwd, ["pr", "diff", n, ...R]));
      let text = patch;
      if (typeof input.path === "string") {
        const sections = patch.split(/(?=^diff --git )/m);
        text = sections.filter((s) => s.startsWith(`diff --git a/${input.path} `) || s.includes(` b/${input.path}\n`)).join("");
      }
      const truncated = text.length > MAX_PATCH_BYTES;
      return { patch: truncated ? text.slice(0, text.lastIndexOf("\ndiff --git ", MAX_PATCH_BYTES) + 1) : text, truncated, nextCursor: null };
    },
    handlers: {
      "pullRequests.list": (input: Json) => list(input),
      "pullRequests.listStats": async (input: { refs: Ref[] }) => ({
        stats: await Promise.all(
          input.refs.map(async (ref) => {
            const raw = (await view(ref)) as Json;
            return { projectId: ref.projectId, host: "github.com", repository: ref.repository, number: ref.number, additions: raw.additions ?? 0, deletions: raw.deletions ?? 0 };
          }),
        ),
      }),
      "pullRequests.filterOptions": async (input: Json) => {
        const targets = await githubProjects(input);
        const out = { labels: [] as Json[], authors: [] as Json[], references: [] as Json[], truncated: false };
        for (const { p, repository } of targets.slice(0, 10)) {
          if (input.kind === "labels") {
            const rows = await cached(`labels:${repository}`, () =>
              runJson<Json[]>("filterOptions", p.workspaceRoot, ["label", "list", "-R", repository, "--limit", "200", "--json", "name,color,description"]),
            );
            out.labels.push(...labels(rows));
          } else if (input.kind === "authors") {
            const rows = await cached(`authors:${repository}`, () =>
              runJson<Json[]>("filterOptions", p.workspaceRoot, ["pr", "list", "-R", repository, "--state", "all", "--limit", "100", "--json", "author"]),
            );
            for (const row of rows) {
              const a = actor(row.author);
              if (a && !out.authors.some((b) => b.login === a.login)) out.authors.push(a);
            }
          } else {
            const search = typeof input.query === "string" ? input.query : "";
            const rows = await runJson<Json[]>("filterOptions", p.workspaceRoot, [
              "search", "issues", "--repo", repository, "--include-prs", "--limit", "20", "--json", "number,title,state,isPullRequest", ...(search ? [search] : ["--sort", "updated"]),
            ]).catch(() => [] as Json[]);
            for (const row of rows) {
              out.references.push({
                reference: `#${row.number}`,
                kind: row.isPullRequest ? "change-request" : "issue",
                number: row.number,
                title: row.title ?? "",
                state: row.state === "merged" ? "merged" : row.state === "closed" ? "closed" : "open",
              });
            }
          }
        }
        if (typeof input.query === "string" && input.kind !== "references") {
          const q = input.query.toLowerCase();
          out.labels = out.labels.filter((l) => l.name.toLowerCase().includes(q));
          out.authors = out.authors.filter((a) => a.login.toLowerCase().includes(q));
        }
        return out;
      },
      "pullRequests.summary": async (ref: Ref) => summaryOf(ref, (await view(ref)) as Json),
      "pullRequests.preview": async (ref: Ref) => {
        const raw = (await view(ref)) as Json;
        return {
          projectId: ref.projectId,
          repository: ref.repository,
          number: raw.number,
          title: raw.title || `#${raw.number}`,
          url: raw.url,
          author: actor(raw.author),
          state: prState(raw.state),
          isDraft: raw.isDraft === true,
          createdAt: raw.createdAt,
          updatedAt: raw.updatedAt,
          observedAt: Date.now(),
        };
      },
      "pullRequests.routing": async (ref: Ref) => {
        const p = project(ref.projectId);
        const login = (await viewer()) ?? "unknown";
        return { accountId: `github.com/${login}`, host: "github.com", provider: "github", viewer: login, projectTitle: p.title, workspaceRoot: p.workspaceRoot };
      },
      "pullRequests.routingIdentity": async (input: { host: string }) => {
        const login = await viewer();
        if (!login) {
          throw new PullRequestUnavailableError({ reason: "cli-unauthenticated", provider: "github" as never, host: input.host });
        }
        return { accountId: `github.com/${login}`, host: input.host, provider: "github", viewer: login };
      },
      "pullRequests.stack": async () => null,
      "pullRequests.linkedThreads": async (ref: Ref) => {
        const raw = (await view(ref)) as Json;
        const threads = (options.threads?.() ?? []).filter(
          (t) => t.deletedAt === null && t.projectId === ref.projectId && t.branch === raw.headRefName,
        );
        return { threads: threads.map((t) => ({ id: t.id, projectId: t.projectId, title: t.title, archivedAt: t.archivedAt })) };
      },
      "pullRequests.detail": (ref: Ref) => detail(ref),
      "pullRequests.reviewGuide": (ref: Ref) => guideResult(ref),
      "pullRequests.generateReviewGuide": (ref: Ref) => generateGuide(ref),
      "pullRequests.checks": async (ref: Ref) => {
        const raw = (await view(ref)) as Json;
        return { observedAt: Date.now(), state: prState(raw.state), checks: (raw.statusCheckRollup ?? []).map(check) };
      },
      "pullRequests.activity": async (ref: Ref) => {
        const [{ activity }, raw] = await Promise.all([activityOf(ref), view(ref) as Promise<Json>]);
        return { ...activity, author: actor(raw.author) };
      },
      // Every thread's comments arrive with the activity; there is no further page.
      "pullRequests.threadComments": async () => ({ comments: [], nextCursor: null }),
      "pullRequests.diffFileContents": async (input: Json) => {
        const ref = input as Ref;
        const { cwd } = target(ref);
        let base: string;
        let head: string;
        if (typeof input.commit === "string") {
          head = input.commit;
          base = (await runJson<Json>("diffFileContents", cwd, ["api", `repos/${ref.repository}/commits/${input.commit}`])).parents?.[0]?.sha ?? input.commit;
        } else {
          const raw = (await view(ref)) as Json;
          head = raw.headRefOid;
          const mergeBase = await runJson<Json>("diffFileContents", cwd, ["api", `repos/${ref.repository}/compare/${raw.baseRefOid}...${raw.headRefOid}`]);
          base = mergeBase.merge_base_commit?.sha ?? raw.baseRefOid;
        }
        const [oldContents, newContents] = await Promise.all([
          input.changeType === "new" ? "" : rawFile(cwd, ref.repository, input.oldPath, base),
          input.changeType === "deleted" ? "" : rawFile(cwd, ref.repository, input.newPath, head),
        ]);
        return { oldContents, newContents };
      },
      "pullRequests.filesViewed": async (ref: Ref) => {
        const files = await filesOf(ref);
        return {
          files: files.nodes
            .filter((f) => f.viewerViewedState === "VIEWED" || f.viewerViewedState === "DISMISSED")
            .map((f) => ({ path: f.path, state: f.viewerViewedState === "VIEWED" ? "viewed" : "dismissed" })),
          truncated: files.totalCount > files.nodes.length,
        };
      },
      "pullRequests.changeBreakdown": async (ref: Ref) => {
        const files = await filesOf(ref);
        if (files.totalCount > files.nodes.length) return null;
        const zero = () => ({ additions: 0, deletions: 0 });
        const out = { code: zero(), tests: zero(), mocks: zero(), generated: zero(), docs: zero() };
        for (const file of files.nodes) {
          const bucket = out[fileKind(file.path)];
          bucket.additions += file.additions ?? 0;
          bucket.deletions += file.deletions ?? 0;
        }
        return out;
      },
      "pullRequests.setFilesViewed": async (input: Json) => {
        const ref = input as Ref;
        const { cwd } = target(ref);
        const id = await nodeId(ref);
        for (const file of input.files as Array<{ path: string; viewed: boolean }>) {
          const name = file.viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
          await graphql("setFilesViewed", cwd, `mutation($id:ID!,$path:String!){${name}(input:{pullRequestId:$id,path:$path}){clientMutationId}}`, { id, path: file.path });
        }
        cache.delete(`files:${ref.repository}#${ref.number}`);
      },
      "pullRequests.runAction": (input: Json) => action(input),
      "pullRequests.update": async (input: Json) => {
        const ref = input as Ref;
        const { cwd, R, n } = target(ref);
        await mutate("mutation", ref, async () => {
          if (input.title !== undefined || input.body !== undefined) {
            await run("update", cwd, [
              "pr", "edit", n, ...R,
              ...(input.title !== undefined ? ["--title", input.title] : []),
              ...(input.body !== undefined ? ["--body-file", "-"] : []),
            ], input.body);
          }
          if (typeof input.maintainerCanModify === "boolean") {
            await run("update", cwd, ["api", "-X", "PATCH", `repos/${ref.repository}/pulls/${ref.number}`, "-F", `maintainer_can_modify=${input.maintainerCanModify}`]);
          }
        });
      },
      "pullRequests.comment": async (input: Json) => {
        const ref = input as Ref;
        const { cwd, R, n } = target(ref);
        await mutate("mutation", ref, () => run("comment", cwd, ["pr", "comment", n, ...R, "--body-file", "-"], input.body));
      },
      "pullRequests.updateComment": async (input: Json) => {
        const ref = input as Ref;
        const { cwd } = target(ref);
        const mutation =
          input.kind === "review-comment"
            ? "mutation($id:ID!,$body:String!){updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body}){clientMutationId}}"
            : "mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){clientMutationId}}";
        await mutate("mutation", ref, () => graphql("updateComment", cwd, mutation, { id: input.commentId, body: input.body }));
      },
      "pullRequests.submitReview": async (input: Json) => {
        const ref = input as Ref;
        const { cwd } = target(ref);
        const body = {
          ...(input.expectedHeadSha ? { commit_id: input.expectedHeadSha } : {}),
          body: input.body,
          event: reviewEvent[input.verdict] ?? "COMMENT",
          comments: (input.comments as Json[]).map((c) => {
            const end = position(c.position);
            const start = c.startPosition ? position(c.startPosition) : null;
            return {
              path: c.path,
              body: c.body,
              line: end.line,
              side: end.side,
              ...(start && start.line !== end.line ? { start_line: start.line, start_side: start.side } : {}),
            };
          }),
        };
        await mutate("mutation", ref, () =>
          run("submitReview", cwd, ["api", "-X", "POST", `repos/${ref.repository}/pulls/${ref.number}/reviews`, "--input", "-"], JSON.stringify(body)),
        );
      },
      "pullRequests.replyToThread": async (input: Json) => {
        const ref = input as Ref;
        await mutate("mutation", ref, () =>
          graphql("replyToThread", target(ref).cwd, "mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){clientMutationId}}", {
            id: input.threadId,
            body: input.body,
          }),
        );
      },
      "pullRequests.setThreadResolution": async (input: Json) => {
        const ref = input as Ref;
        const name = input.resolved ? "resolveReviewThread" : "unresolveReviewThread";
        await mutate("mutation", ref, () =>
          graphql("setThreadResolution", target(ref).cwd, `mutation($id:ID!){${name}(input:{threadId:$id}){clientMutationId}}`, { id: input.threadId }),
        );
      },
      "pullRequests.setReaction": async (input: Json) => {
        const ref = input as Ref;
        const subjectId = typeof input.subjectId === "string" ? input.subjectId : await nodeId(ref);
        const name = input.reacted ? "addReaction" : "removeReaction";
        await mutate("mutation", ref, () =>
          graphql("setReaction", target(ref).cwd, `mutation($id:ID!){${name}(input:{subjectId:$id,content:${REACTIONS[input.content] ?? "THUMBS_UP"}}){clientMutationId}}`, { id: subjectId }),
        );
      },
      "pullRequests.reviewerCandidates": async (input: Json) => {
        const ref = input as Ref;
        const { cwd } = target(ref);
        const [owner, name] = ref.repository.split("/");
        const [raw, data] = await Promise.all([
          view(ref) as Promise<Json>,
          graphql(
            "reviewerCandidates",
            cwd,
            "query($owner:String!,$name:String!,$q:String!){repository(owner:$owner,name:$name){assignableUsers(first:50,query:$q){totalCount nodes{login name avatarUrl}}}}",
            { owner: owner!, name: name!, q: typeof input.query === "string" ? input.query : "" },
          ),
        ]);
        const requested = new Set((raw.reviewRequests ?? []).map((r: Json) => r.login ?? r.slug));
        const users = data.repository.assignableUsers;
        return {
          candidates: users.nodes
            .filter((u: Json) => u.login !== raw.author?.login)
            .map((u: Json) => ({ ...actor(u), id: u.login, kind: "user", isRequested: requested.has(u.login) })),
          truncated: users.totalCount > users.nodes.length,
        };
      },
      "pullRequests.requestReviewers": async (input: Json) => {
        const ref = input as Ref;
        const { cwd, R, n } = target(ref);
        const flag = input.requested ? "--add-reviewer" : "--remove-reviewer";
        const ids = (input.reviewers as Json[]).map((r) => r.id).join(",");
        await mutate("mutation", ref, () => run("requestReviewers", cwd, ["pr", "edit", n, ...R, flag, ids]));
      },
      "pullRequests.labelCandidates": async (ref: Ref) => {
        const { cwd } = target(ref);
        const [raw, rows] = await Promise.all([
          view(ref) as Promise<Json>,
          cached(`labels:${ref.repository}`, () =>
            runJson<Json[]>("labelCandidates", cwd, ["label", "list", "-R", ref.repository, "--limit", "200", "--json", "name,color,description"]),
          ),
        ]);
        const applied = new Set((raw.labels ?? []).map((l: Json) => l.name));
        return {
          candidates: labels(rows).map((l) => ({ ...l, description: l.description ?? null, isApplied: applied.has(l.name) })),
          truncated: rows.length >= 200,
        };
      },
      "pullRequests.setLabels": async (input: Json) => {
        const ref = input as Ref;
        const { cwd, R, n } = target(ref);
        const flag = input.applied ? "--add-label" : "--remove-label";
        await mutate("mutation", ref, () => run("setLabels", cwd, ["pr", "edit", n, ...R, flag, (input.labels as string[]).join(",")]));
      },
      "pullRequests.invalidate": async (input: Json) => {
        refresh("invalidate", input.reference as Ref | undefined);
      },
      "pullRequests.reportState": async () => undefined,
      "pullRequests.subscribeRefreshes": (input: { scoped?: boolean }, { signal }: { signal: AbortSignal }) =>
        pushStream<unknown>(signal, (push) => {
          push(input.scoped ? { revision } : revision);
          const listener = (event: Json) => push(input.scoped ? event : event.revision);
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
      "pullRequests.subscribeLinkedThreadRefreshes": (_input: unknown, { signal }: { signal: AbortSignal }) =>
        pushStream<unknown>(signal, (push) => {
          push(0);
          return () => {};
        }),
    } as unknown as PlainHandlers,
  };
}

/** The HTTP route for POST /api/pull-requests/diff. */
export function pullRequestDiffRoute(prs: ReturnType<typeof createPullRequests>) {
  return async (request: Request, pathname: string): Promise<Response | null> => {
    if (pathname !== "/api/pull-requests/diff" || request.method !== "POST") return null;
    try {
      const input = (await request.json()) as Json;
      return Response.json(await prs.diff(input));
    } catch (error) {
      const tagged = error as { _tag?: string };
      const body = tagged._tag
        ? JSON.parse(JSON.stringify(error))
        : { _tag: "PullRequestOperationError", operation: "diff", detail: error instanceof Error ? error.message : String(error) };
      return Response.json(body, { status: 503 });
    }
  };
}
