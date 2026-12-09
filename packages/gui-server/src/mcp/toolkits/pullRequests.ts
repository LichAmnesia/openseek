// Pull request tools for a thread's agents (upstream apps/server/src/mcp/toolkits/pullRequests
// @962ed9cb): link PRs to threads, read and list them, open, update, review, merge, and read or
// re-run CI. Reads and changes go through OpenSeek's own pullRequests.* RPC handlers (GitHub via
// `gh`); what those do not cover (creating a PR, CI logs and re-runs, diffs) runs `gh` and `git`
// directly through the injected runners.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { type McpCaller, type McpToolDefinition, McpToolError, type RpcCall } from "../server.ts";
import {
  CheckLogsInput,
  CreatePullRequestInput,
  GuideTarget,
  LinkPullRequestsInput,
  ListPullRequestsInput,
  ListThreadPullRequestsInput,
  MergeInput,
  PullRequestReadSection,
  PullRequestTargetInput,
  ReadGuideInput,
  ReadPullRequestInput,
  RerunChecksInput,
  RespondInput,
  ReviewInput,
  ReviewLineComment,
  ThreadPullRequestInput,
  UnlinkPullRequestsInput,
  UpdatePullRequestInput,
  WatchPullRequestInput,
  WriteGuidesInput,
} from "./pullRequestSchemas.ts";
import {
  type CommandRun,
  GITHUB_HOST,
  type ToolkitProject,
  type ToolkitThread,
  commandId,
  conversationPage,
  decodeCursor,
  diffPage,
  encodeCursor,
  errorMessage,
  githubRepositories,
  isHeadSha,
  patchLines,
  requireThreadOf,
  reviewPosition,
  sameRepository,
} from "./pullRequestSupport.ts";

type Json = Record<string, any>;

export interface PullRequestToolsDeps {
  /** In-process RPC: pullRequests.* and orchestration.dispatchCommand. */
  readonly rpc: RpcCall;
  readonly thread: (threadId: string) => ToolkitThread | undefined;
  readonly projects: () => ReadonlyArray<ToolkitProject>;
  readonly gh: CommandRun;
  readonly git: CommandRun;
  /**
   * Asks the person behind a thread (a question card in its running turn). Below full access a
   * push that would run the repository's hooks waits for their yes, every time.
   */
  readonly ask?: (
    threadId: string,
    question: { header: string; question: string; options: ReadonlyArray<{ label: string; description: string }> },
  ) => Promise<string | null>;
}

export const PUSH_WITH_HOOKS = "Push and run hooks";
export const CANCEL_PUSH = "Cancel push";

/** The repository's hooks a `git push` would run: pre-push and reference-transaction files, and hook.<name>.command. */
export async function pushHooks(git: CommandRun, cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of ["pre-push", "reference-transaction"]) {
    const path = await git(cwd, ["rev-parse", "--git-path", `hooks/${name}`]);
    if (path.code === 0 && existsSync(resolve(cwd, path.stdout.trim()))) found.push(path.stdout.trim());
  }
  const configured = await git(cwd, ["config", "--get-regexp", "^hook\\..*\\.command$"]);
  if (configured.code === 0) {
    for (const line of configured.stdout.split("\n")) if (line.trim()) found.push(line.trim());
  }
  return found;
}

// ---- texts ----

/** A delegated child's report is how its parent learns the PR, so the link result asks for it. */
export const CHILD_PULL_REQUEST_REPORT_NEXT =
  "End your reply with: PR <full URL>, head <SHA>, checks and reviews <state>.";

export const WATCH_UNSUPPORTED =
  "Watching pull requests is not available in OpenSeek yet: nothing would wake this thread on checks, reviews or merges. Check the PR yourself with pull_request_read and ci_logs.";

const PUSH_HOOKS_SKIPPED =
  "The repository's push hooks were not run, because this client cannot ask a person to approve them.";
const PUSH_DECLINED = "The user declined to run the repository's push hooks, so nothing was pushed and no PR was opened.";
const LABELS_NOT_ADDED =
  "Its labels could not be added. Add them with pull_request_update, which says why if it fails.";
const BRANCH_HAS_NONE =
  "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";
const CURSOR_INVALID = "This cursor is not from this tool. Pass a nextCursor from its last result.";
const projectNotFound = (repository: string) =>
  `No project in this environment is a checkout of ${repository}, so its pull requests cannot be read here. Add one with openseek_project_create.`;

const PULL_REQUEST_LIST_PAGE_SIZE = 50;
const TAIL_LINES = 200;

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

// ---- targets ----

interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

const PULL_URL = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const REPOSITORY = /^[^/\s]+\/[^/\s]+$/;

const keyOf = (link: { host?: unknown; repository?: unknown; number?: unknown }) =>
  `${String(link.host ?? "").toLowerCase()} ${String(link.repository ?? "")
    .replace(/\.git$/i, "")
    .toLowerCase()} ${Number(link.number)}`;

/** Upstream resolveTarget, for GitHub-shaped URLs and hosts. */
export function resolvePullRequestTarget(input: {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}): ResolvedTarget {
  if (input.url !== undefined) {
    const match = PULL_URL.exec(input.url);
    if (match) {
      const [, host, repository, number] = match;
      return {
        host: host!.toLowerCase(),
        repository: repository!.toLowerCase(),
        number: Number(number),
        url: `https://${host}/${repository}/pull/${number}`,
      };
    }
    let parsed: URL | null = null;
    try {
      parsed = new URL(input.url);
    } catch {
      parsed = null;
    }
    if (
      parsed === null ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.host.toLowerCase() === GITHUB_HOST ||
      input.repository === undefined ||
      input.number === undefined
    ) {
      throw new McpToolError(
        "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.",
      );
    }
    if (!REPOSITORY.test(input.repository)) {
      throw new McpToolError("Pass repository as owner/repo, without the host.");
    }
    return {
      host: parsed.host.toLowerCase(),
      repository: input.repository.toLowerCase(),
      number: input.number,
      url: input.url,
    };
  }
  if (input.repository === undefined || input.number === undefined) {
    throw new McpToolError("Pass either url, or both repository and number.");
  }
  if (!REPOSITORY.test(input.repository)) {
    throw new McpToolError("Pass repository as owner/repo, without the host.");
  }
  const host = (input.host ?? GITHUB_HOST).toLowerCase();
  const repository = input.repository.toLowerCase();
  return {
    host,
    repository,
    number: input.number,
    url: `https://${host}/${repository}/pull/${input.number}`,
  };
}

const identityOf = (target: ResolvedTarget) => ({
  host: target.host,
  repository: target.repository,
  number: target.number,
  url: target.url,
});

const noLinkedEnvironment = (input: { readonly environmentId?: unknown }) => {
  if (input.environmentId !== undefined) {
    throw new McpToolError(
      "OpenSeek has no linked environments, so environmentId cannot be used. Omit it to act in this one.",
    );
  }
};

function checksSummary(checks: ReadonlyArray<Json>) {
  let passed = 0;
  let pending = 0;
  const failed: Array<string> = [];
  for (const check of checks) {
    if (check.status === "failure" || check.status === "cancelled") failed.push(check.name);
    else if (check.status === "pending" || check.status === "action-required") pending += 1;
    else passed += 1;
  }
  return { passed, pending, failed };
}

const visibleLinks = (thread: ToolkitThread) =>
  (thread.pullRequests ?? []).filter((link) => link.source !== "stack-dismissed");

/** A GitHub Actions job's run and job ids, from a check's details URL. */
const actionsJob = (url: unknown) => {
  const match = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(String(url ?? ""));
  return match ? { run: match[1]!, job: match[2]! } : null;
};

export function pullRequestTools(deps: PullRequestToolsDeps): McpToolDefinition[] {
  const repositoryOf = githubRepositories(deps.git);
  const project = (projectId: string) => deps.projects().find((p) => p.id === projectId);

  const thread = (caller: McpCaller, requested?: string) =>
    requireThreadOf(deps.thread, requested ?? caller.threadId);

  const dispatch = (command: Json) => deps.rpc("orchestration.dispatchCommand", command);

  const childNext = (t: ToolkitThread) =>
    t.lineage?.relationshipToParent === "subagent" ? { next: CHILD_PULL_REQUEST_REPORT_NEXT } : {};

  const run = async (
    operation: string,
    runner: CommandRun,
    cwd: string,
    args: string[],
    input?: string,
  ) => {
    const result = await runner(cwd, args, input);
    if (result.code !== 0) {
      const text = (result.stderr || result.stdout).trim();
      throw new McpToolError(text.split("\n")[0] || `${operation} failed.`);
    }
    return result.stdout;
  };

  /** The project here whose origin is the repository; `preferred` wins a tie. */
  const projectForRepository = async (repository: string, preferred?: ToolkitProject) => {
    if (preferred) {
      const own = await repositoryOf(preferred);
      if (own && sameRepository(own, repository)) return preferred;
    }
    for (const candidate of deps.projects()) {
      const own = await repositoryOf(candidate);
      if (own && sameRepository(own, repository)) return candidate;
    }
    return undefined;
  };

  /** The thread, its project, and the PR the input names (default: the branch's). */
  const locate = async (input: ThreadPullRequestInput, caller: McpCaller) => {
    noLinkedEnvironment(input);
    const t = thread(caller);
    const p = project(t.projectId);
    if (!p) throw new McpToolError(projectNotFound(input.repository ?? ""));
    const own = await repositoryOf(p);
    let named: { number: number; repository: string | undefined; unsynced?: boolean } | null = null;
    if (input.number !== undefined) {
      named = { number: input.number, repository: input.repository ?? own ?? undefined };
    } else {
      // Status sync sets branchPullRequest later, so a PR this thread just opened counts too,
      // unless it is another branch's.
      const branch = t.branchPullRequest ?? null;
      const opened =
        branch === null
          ? [...(t.pullRequests ?? [])]
              .reverse()
              .find(
                (link) =>
                  link.source === "created" &&
                  (link.snapshot == null || link.snapshot.headBranch === t.branch),
              )
          : undefined;
      const found = branch ?? opened ?? null;
      if (found !== null) {
        named = {
          number: Number(found.number),
          repository: String(found.repository),
          unsynced: found === opened && opened?.snapshot == null,
        };
      }
    }
    if (named === null) throw new McpToolError(BRANCH_HAS_NONE);
    if (named.repository === undefined) throw new McpToolError(projectNotFound(""));
    const target = resolvePullRequestTarget({ repository: named.repository, number: named.number });
    const ref = { projectId: p.id, repository: target.repository, number: target.number };
    if (input.number === undefined && named.unsynced) {
      // Not synced yet, so only the host knows which branch it was opened from.
      const summary = await deps.rpc<Json>("pullRequests.summary", ref);
      if (summary.headBranch !== t.branch) throw new McpToolError(BRANCH_HAS_NONE);
    }
    return { thread: t, project: p, target, ref, cwd: t.worktreePath ?? p.workspaceRoot };
  };

  type Located = Awaited<ReturnType<typeof locate>>;

  const patchOf = (located: Located) =>
    run("diff", deps.gh, located.cwd, [
      "pr",
      "diff",
      String(located.ref.number),
      "-R",
      located.ref.repository,
    ]);

  const requireHead = async (located: Located, expected: string) => {
    const detail = await deps.rpc<Json>("pullRequests.detail", located.ref);
    const head = typeof detail.headSha === "string" ? detail.headSha : null;
    if (head === null) {
      throw new McpToolError("The host did not report this PR's head. Try again.");
    }
    if (!isHeadSha(head, expected)) {
      throw new McpToolError(
        `The PR head moved from expectedHeadSha to ${head}. Read it again with pull_request_read.`,
      );
    }
  };

  const link = (t: ToolkitThread, target: ResolvedTarget, source: "agent" | "created") =>
    dispatch({
      type: "thread.pull-request.link",
      commandId: commandId(source === "created" ? "mcp-pr-create" : "mcp-pr-link", t.id),
      threadId: t.id,
      host: target.host,
      repository: target.repository,
      number: target.number,
      url: target.url,
      source,
    });

  const isLinked = (t: ToolkitThread, target: ResolvedTarget) =>
    visibleLinks(t).some((entry) => keyOf(entry) === keyOf(target));

  const failingOrNamed = (checks: ReadonlyArray<Json>, name: string | undefined) => {
    if (name === undefined) {
      return checks.filter((check) => check.status === "failure" || check.status === "cancelled");
    }
    const named = checks.filter((check) => check.name === name);
    if (named.length === 0) {
      throw new McpToolError(
        `No check named ${name} on this PR. Checks: ${checks.map((check) => check.name).join(", ") || "none"}.`,
      );
    }
    return named;
  };

  const guideProject = async (caller: McpCaller, target: ResolvedTarget) => {
    const t = deps.thread(caller.threadId);
    const callerProject = t ? project(t.projectId) : undefined;
    return { own: await projectForRepository(target.repository, callerProject), callerProject };
  };

  return [
    {
      name: "link_pull_request",
      title: "Link pull request to thread",
      description:
        "Link a PR to this thread. OpenSeek shows its status. For several PRs, use `link_pull_requests`.",
      parameters: PullRequestTargetInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: PullRequestTargetInput, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        const target = resolvePullRequestTarget(input);
        if (isLinked(t, target)) {
          return { structured: { ...identityOf(target), alreadyLinked: true, ...childNext(t) } };
        }
        await link(t, target, "agent");
        return { structured: { ...identityOf(target), alreadyLinked: false, ...childNext(t) } };
      },
    },
    {
      name: "link_pull_requests",
      title: "Link pull requests to thread",
      description:
        "Link several PRs to a thread. Use it instead of one `link_pull_request` per PR. URLs that are not PRs come back in `invalidUrls`.",
      parameters: LinkPullRequestsInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: typeof LinkPullRequestsInput.Type, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        const targets: ResolvedTarget[] = [];
        const invalidUrls: string[] = [];
        for (const url of input.urls) {
          let target: ResolvedTarget;
          try {
            target = resolvePullRequestTarget({ url });
          } catch {
            invalidUrls.push(url);
            continue;
          }
          if (!targets.some((seen) => keyOf(seen) === keyOf(target))) targets.push(target);
        }
        const fresh = targets.filter((target) => !isLinked(t, target));
        const already = targets.filter((target) => isLinked(t, target));
        for (const target of fresh) await link(t, target, "agent");
        const byRepository = (prs: ReadonlyArray<ResolvedTarget>) => {
          const groups = new Map<string, ResolvedTarget[]>();
          for (const pr of prs) {
            const key = `${pr.host}/${pr.repository}`;
            groups.set(key, [...(groups.get(key) ?? []), pr]);
          }
          return [...groups.values()].map((group) => ({
            host: group[0]!.host,
            repository: group[0]!.repository,
            numbers: group.map((pr) => pr.number),
          }));
        };
        return {
          structured: {
            linked: byRepository(fresh),
            alreadyLinked: byRepository(already),
            linkedCount: targets.length,
            ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
            ...childNext(t),
          },
        };
      },
    },
    {
      name: "unlink_pull_request",
      title: "Unlink pull request from thread",
      description:
        "Remove a PR link from this thread. Succeeds with `wasLinked=false` when it was not linked.",
      parameters: PullRequestTargetInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: PullRequestTargetInput, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        const target = resolvePullRequestTarget(input);
        const result = { host: target.host, repository: target.repository, number: target.number };
        if (!isLinked(t, target)) return { structured: { ...result, wasLinked: false } };
        await dispatch({
          type: "thread.pull-request.unlink",
          commandId: commandId("mcp-pr-unlink", t.id),
          threadId: t.id,
          ...result,
        });
        return { structured: { ...result, wasLinked: true } };
      },
    },
    {
      name: "unlink_pull_requests",
      title: "Unlink pull requests by state",
      description:
        "Unlink a thread's PRs whose last known state is in `states`. Use it instead of one `unlink_pull_request` per PR. PRs with no known state stay linked.",
      parameters: UnlinkPullRequestsInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: typeof UnlinkPullRequestsInput.Type, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        const visible = visibleLinks(t);
        const matching = visible.flatMap((entry) => {
          const state = entry.snapshot?.state;
          return typeof state === "string" && (input.states as readonly string[]).includes(state)
            ? [
                {
                  host: String(entry.host).toLowerCase(),
                  repository: String(entry.repository).toLowerCase(),
                  number: Number(entry.number),
                  state,
                },
              ]
            : [];
        });
        for (const { host, repository, number } of matching) {
          await dispatch({
            type: "thread.pull-request.unlink",
            commandId: commandId("mcp-pr-unlink", t.id),
            threadId: t.id,
            host,
            repository,
            number,
          });
        }
        // Numbers grouped by repository and state keep a large batch's result small.
        const groups = new Map<string, typeof matching>();
        for (const pr of matching) {
          const key = `${pr.host}/${pr.repository}/${pr.state}`;
          groups.set(key, [...(groups.get(key) ?? []), pr]);
        }
        return {
          structured: {
            unlinked: [...groups.values()].map((prs) => ({
              host: prs[0]!.host,
              repository: prs[0]!.repository,
              state: prs[0]!.state,
              numbers: prs.map((pr) => pr.number),
            })),
            unlinkedCount: matching.length,
            remaining: visible.length - matching.length,
          },
        };
      },
    },
    {
      name: "list_thread_pull_requests",
      title: "List thread pull requests",
      description:
        "List a thread's PRs, with last known state and stack order (bottom to top). Not an end-of-work check.",
      parameters: ListThreadPullRequestsInput,
      annotations: { ...readOnly, openWorldHint: false },
      capability: "pull-requests",
      handler: async (input: typeof ListThreadPullRequestsInput.Type, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        // A total order that survives unlinking: the cursor names a position, not an index.
        const position = (entry: Json) =>
          [
            String(entry.linkedAt ?? ""),
            String(entry.host ?? ""),
            String(entry.repository ?? ""),
            String(entry.number).padStart(10, "0"),
          ].join(" ");
        const states = input.states as readonly string[] | undefined;
        const after = visibleLinks(t)
          // An empty list is no filter: clients that fill every optional field send `[]`.
          .filter(
            (entry) =>
              states === undefined ||
              states.length === 0 ||
              states.includes(entry.snapshot?.state ?? "open"),
          )
          .map((entry) => ({ entry, position: position(entry) }))
          .filter((item) => input.cursor === undefined || item.position > input.cursor)
          .sort((left, right) => (left.position < right.position ? -1 : 1));
        const page = after.slice(0, PULL_REQUEST_LIST_PAGE_SIZE);
        return {
          structured: {
            pullRequests: page.map(({ entry }) => ({
              host: String(entry.host).toLowerCase(),
              repository: entry.repository,
              number: entry.number,
              url: entry.url,
              source: entry.source,
              watching: entry.watch !== undefined,
              state: entry.snapshot?.state ?? null,
              title: entry.snapshot?.title ?? null,
              headBranch: entry.snapshot?.headBranch ?? null,
              baseBranch: entry.snapshot?.baseBranch ?? null,
              isDraft: entry.snapshot?.isDraft ?? null,
              // OpenSeek reads no stacks (pullRequests.stack is null), so no PR has a layer.
              stack: null,
            })),
            chains: [],
            nextCursor: after.length > page.length ? page.at(-1)!.position : null,
          },
        };
      },
    },
    {
      name: "watch_pull_request",
      title: "Watch pull request",
      description:
        "Watch an open PR for this thread, linking it if needed. OpenSeek wakes you on failed checks, passed required checks, new comments or reviews, conflicts, and once on merge or close unless you did it via CLI. Handle old comments first; only new ones wake you. After this call, end your turn. The watch stays on: do not call this again on a wake. A wake is not a merge decision. Check readiness yourself.",
      parameters: WatchPullRequestInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: typeof WatchPullRequestInput.Type) => {
        noLinkedEnvironment(input);
        throw new McpToolError(WATCH_UNSUPPORTED);
      },
    },
    {
      name: "unwatch_pull_request",
      title: "Stop watching pull request",
      description: "Stop watching a PR for this thread. It stays linked.",
      parameters: PullRequestTargetInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "pull-requests",
      handler: async (input: PullRequestTargetInput, caller) => {
        noLinkedEnvironment(input);
        const t = thread(caller, input.threadId);
        const target = resolvePullRequestTarget(input);
        const existing = visibleLinks(t).find((entry) => keyOf(entry) === keyOf(target));
        const wasWatching = existing !== undefined && existing.watch !== undefined;
        if (wasWatching) {
          await dispatch({
            type: "thread.pull-request.watch",
            commandId: commandId("mcp-pr-unwatch", t.id),
            threadId: t.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
            watching: false,
          });
        }
        return { structured: { ...identityOf(target), watching: false, wasWatching } };
      },
    },
    {
      name: "write_pull_request_guides",
      title: "Write pull request guides",
      description:
        "Write review guides for up to 20 PRs (the tour in the PR Guide tab). Returns once runs start. Each run takes minutes in a temporary checkout. A run for the same head is joined. Read with `read_pull_request_guide`. Fails while guides are off.",
      parameters: WriteGuidesInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof WriteGuidesInput.Type, caller) => {
        noLinkedEnvironment(input);
        const guides = await Promise.all(
          input.pullRequests.map(async (entry: GuideTarget) => {
            let target: ResolvedTarget;
            try {
              target = resolvePullRequestTarget(entry);
            } catch (cause) {
              return {
                host: entry.host ?? "",
                repository: entry.repository ?? "",
                number: entry.number ?? 0,
                url: entry.url ?? "",
                outcome: "failed" as const,
                detail: errorMessage(cause),
              };
            }
            const { own } = await guideProject(caller, target);
            if (own === undefined) {
              return {
                ...identityOf(target),
                outcome: "failed" as const,
                detail: projectNotFound(target.repository),
              };
            }
            const ref = { projectId: own.id, repository: target.repository, number: target.number };
            try {
              const before = await deps.rpc<Json>("pullRequests.reviewGuide", ref);
              if (before.run?._tag === "Running" && before.run.headSha === before.currentHeadSha) {
                return { ...identityOf(target), outcome: "running" as const, detail: null };
              }
              await deps.rpc("pullRequests.generateReviewGuide", ref);
              return { ...identityOf(target), outcome: "started" as const, detail: null };
            } catch (cause) {
              return {
                ...identityOf(target),
                outcome: "failed" as const,
                detail: errorMessage(cause),
              };
            }
          }),
        );
        return { structured: { guides } };
      },
    },
    {
      name: "read_pull_request_guide",
      title: "Read pull request guide",
      description:
        "Read a PR's stored review guide and run state. `guide` is null when none exists. Never starts a run.",
      parameters: ReadGuideInput,
      annotations: { ...readOnly, openWorldHint: true },
      capability: "pull-requests",
      handler: async (input: typeof ReadGuideInput.Type, caller) => {
        noLinkedEnvironment(input);
        const target = resolvePullRequestTarget(input);
        const { own, callerProject } = await guideProject(caller, target);
        // GitHub is readable without a checkout, so the caller's project reads others' PRs.
        const p = own ?? callerProject;
        if (p === undefined) throw new McpToolError(projectNotFound(target.repository));
        const result = await deps.rpc<Json>("pullRequests.reviewGuide", {
          projectId: p.id,
          repository: target.repository,
          number: target.number,
        });
        const guide = result.guide ?? null;
        const currentHeadSha = result.currentHeadSha ?? null;
        return {
          structured: {
            ...identityOf(target),
            guide,
            run: result.run ?? null,
            currentHeadSha,
            stale: guide !== null && currentHeadSha !== null && guide.headSha !== currentHeadSha,
          },
        };
      },
    },
    {
      name: "pull_request_read",
      title: "Read pull request",
      description: "Read a PR's state and check counts. `include` adds detail.",
      parameters: ReadPullRequestInput,
      annotations: { ...readOnly, openWorldHint: true },
      capability: "pull-requests",
      handler: async (input: typeof ReadPullRequestInput.Type, caller) => {
        const cursor = input.cursor === undefined ? undefined : readCursor(input.cursor);
        const located = await locate(input, caller);
        // A cursor continues the one section it came from, with that read's options.
        const sections: ReadonlyArray<PullRequestReadSection> =
          cursor === undefined
            ? (input.include ?? [])
            : "diff" in cursor
              ? ["diff"]
              : [
                  ...(cursor.threads === null ? [] : (["threads"] as const)),
                  ...(cursor.comments === null ? [] : (["comments"] as const)),
                ];
        const includeResolved =
          cursor !== undefined && "includeResolved" in cursor
            ? cursor.includeResolved
            : input.includeResolved === true;
        const wants = (section: PullRequestReadSection) => sections.includes(section);
        const [detail, activity, patch] = await Promise.all([
          deps.rpc<Json>("pullRequests.detail", located.ref),
          deps.rpc<Json>("pullRequests.activity", located.ref),
          wants("diff") ? patchOf(located) : Promise.resolve(null),
        ]);
        const reviewThreads = (activity.reviewThreads ?? []) as Json[];
        const wantsThreads = wants("threads");
        const wantsComments = wants("comments");
        const page =
          wantsThreads || wantsComments
            ? conversationPage(
                { reviewThreads: reviewThreads as never, comments: activity.comments ?? [] },
                cursor !== undefined && "threads" in cursor
                  ? cursor
                  : { threads: wantsThreads ? 0 : null, comments: wantsComments ? 0 : null },
                includeResolved,
              )
            : null;
        const diff =
          patch === null
            ? null
            : diffPage(patch, cursor !== undefined && "diff" in cursor ? Number(cursor.diff) : 0);
        const checks = (detail.checks ?? []) as Json[];
        return {
          structured: {
            ...identityOf(located.target),
            url: typeof detail.url === "string" ? detail.url : located.target.url,
            title: detail.title,
            state: detail.state,
            isDraft: detail.isDraft === true,
            ...(detail.visibility === undefined ? {} : { visibility: detail.visibility }),
            author: detail.author?.login ?? null,
            headBranch: detail.headBranch,
            baseBranch: detail.baseBranch,
            headSha: detail.headSha ?? null,
            mergeability: detail.mergeability,
            // GitHub's `gh` reports behind or not, never by how much.
            behindBy: null,
            autoMergeEnabled: detail.autoMergeEnabled ?? null,
            checks: checksSummary(checks),
            unresolvedThreads: reviewThreads.filter((entry) => !entry.isResolved).length,
            ...(activity.reviewThreadsTruncated === true
              ? { unresolvedThreadsTruncated: true }
              : {}),
            ...(wants("body") ? { body: detail.body ?? "" } : {}),
            ...(wants("checks") ? { checkRuns: checks } : {}),
            ...(page !== null
              ? {
                  conversation: {
                    ...(wantsThreads
                      ? {
                          reviewThreads: page.threads.map((entry) => ({
                            id: entry.id,
                            path: entry.path,
                            line: entry.line ?? null,
                            isResolved: entry.isResolved,
                            isOutdated: entry.isOutdated === true,
                            comments: ((entry.comments ?? []) as Json[]).map((comment) => ({
                              author: comment.author?.login ?? null,
                              body: comment.body,
                              createdAt: comment.createdAt,
                            })),
                            // Every thread's comments arrive with the activity.
                            moreComments: false,
                          })),
                        }
                      : {}),
                    ...(wantsComments
                      ? {
                          comments: page.comments.map((comment: Json) => ({
                            id: comment.id,
                            kind: comment.kind,
                            author: comment.author?.login ?? null,
                            body: comment.body,
                            createdAt: comment.createdAt,
                            path: comment.path ?? null,
                            reviewState: comment.reviewState ?? null,
                          })),
                        }
                      : {}),
                    truncated:
                      (wantsComments && activity.commentsTruncated === true) ||
                      (wantsThreads && activity.reviewThreadsTruncated === true),
                    nextCursor: page.next === null ? null : encodeCursor(page.next),
                  },
                }
              : {}),
            ...(diff !== null
              ? {
                  diff: {
                    patch: diff.patch,
                    truncated: diff.nextOffset !== null,
                    nextCursor:
                      diff.nextOffset === null
                        ? null
                        : encodeCursor({ diff: String(diff.nextOffset) }),
                  },
                }
              : {}),
          },
        };
      },
    },
    {
      name: "pull_request_list",
      title: "List pull requests",
      description: "List PRs in this thread's repository, recently updated first.",
      parameters: ListPullRequestsInput,
      annotations: { ...readOnly, openWorldHint: true },
      capability: "pull-requests",
      handler: async (input: typeof ListPullRequestsInput.Type, caller) => {
        noLinkedEnvironment(input);
        // OpenSeek lists one page per repository and hands out no cursors.
        if (input.cursor !== undefined) throw new McpToolError(CURSOR_INVALID);
        const t = thread(caller);
        const listed = await deps.rpc<Json>("pullRequests.list", {
          projectId: t.projectId,
          state: input.state ?? "open",
          involvement: input.involvement ?? "all",
          limit: input.limit ?? 30,
          ...(input.query === undefined ? {} : { query: input.query }),
        });
        const entries = (listed.entries ?? []) as Json[];
        const failure = (listed.errors ?? [])[0] as Json | undefined;
        if (entries.length === 0 && failure !== undefined) {
          throw new McpToolError(String(failure.message));
        }
        return {
          structured: {
            pullRequests: entries.map((entry) => ({
              number: entry.number,
              title: entry.title,
              url: entry.url,
              author: entry.author?.login ?? null,
              headBranch: entry.headBranch,
              baseBranch: entry.baseBranch,
              state: entry.state,
              isDraft: entry.isDraft === true,
              reviewDecision: entry.reviewDecision ?? null,
              checksState: entry.checksState ?? null,
              updatedAt: entry.updatedAt,
            })),
            truncated: listed.truncated === true,
            nextCursor: null,
          },
        };
      },
    },
    {
      name: "pull_request_create",
      title: "Create pull request",
      description:
        "Push this thread's branch, or `head` when you work in another worktree, then open its PR and link it, or return its open PR.",
      parameters: CreatePullRequestInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof CreatePullRequestInput.Type, caller) => {
        noLinkedEnvironment(input);
        if (input.private === true) {
          throw new McpToolError(
            "GitHub has no private pull requests, so private cannot be set. Omit it to open a normal PR.",
          );
        }
        const t = thread(caller);
        const p = project(t.projectId);
        if (!p) throw new McpToolError(projectNotFound(""));
        const repository = await repositoryOf(p);
        if (repository === null) {
          throw new McpToolError(
            "This thread's project has no GitHub origin, so pull_request_create cannot open a PR here.",
          );
        }
        const cwd = t.worktreePath ?? p.workspaceRoot;
        const head =
          input.head ??
          (
            await run("pull_request_create", deps.git, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
          ).trim();
        if (head === "" || head === "HEAD") {
          throw new McpToolError(
            "This checkout is on a detached HEAD. Pass head, or switch to a branch.",
          );
        }
        // The repository's push hooks are its owner's code. Below full access a person approves
        // them each time (upstream: no "always allow"); where no one can be asked they do not run.
        const fullAccess = t.runtimeMode === "full-access";
        let hooksSkipped = false;
        let runHooks = fullAccess;
        if (!fullAccess) {
          const hooks = await pushHooks(deps.git, cwd);
          if (hooks.length > 0 && deps.ask) {
            const answer = await deps.ask(t.id, {
              header: "Push hooks",
              question: `Pushing ${head} runs this repository's hooks: ${hooks.join(", ")}. Run them and push?`,
              options: [
                { label: PUSH_WITH_HOOKS, description: "Run the hooks, then push and open the PR." },
                { label: CANCEL_PUSH, description: "Push nothing." },
              ],
            });
            if (answer !== PUSH_WITH_HOOKS) throw new McpToolError(PUSH_DECLINED);
            runHooks = true;
          } else {
            hooksSkipped = hooks.length > 0;
          }
        }
        await run("push", deps.git, cwd, [
          "push",
          ...(runHooks ? [] : ["--no-verify"]),
          "-u",
          "origin",
          head,
        ]);
        const open = JSON.parse(
          (await run("pull_request_create", deps.gh, cwd, [
            "pr",
            "list",
            "-R",
            repository,
            "--head",
            head,
            "--state",
            "open",
            "--limit",
            "1",
            "--json",
            "number,url,headRefName",
          ])) || "[]",
        ) as Json[];
        let url: string;
        let created = false;
        let labelsAdded = true;
        if (open[0]?.url) {
          url = String(open[0].url);
        } else {
          const out = await run(
            "pull_request_create",
            deps.gh,
            cwd,
            [
              "pr",
              "create",
              "-R",
              repository,
              "--head",
              head,
              "--title",
              input.title,
              "--body-file",
              "-",
              ...(input.base === undefined ? [] : ["--base", input.base]),
              ...(input.draft === true ? ["--draft"] : []),
            ],
            input.body,
          );
          const found = out
            .trim()
            .split(/\s+/)
            .find((word) => PULL_URL.test(word));
          if (found === undefined) {
            throw new McpToolError(
              "The host accepted the PR but does not list it yet. Find it with pull_request_list.",
            );
          }
          url = found;
          created = true;
          if (input.labels !== undefined) {
            const labelled = await deps.gh(cwd, [
              "pr",
              "edit",
              url,
              "--add-label",
              input.labels.join(","),
            ]);
            labelsAdded = labelled.code === 0;
          }
        }
        const target = resolvePullRequestTarget({ url });
        if (!isLinked(t, target)) await link(t, target, "created");
        await deps.rpc("pullRequests.invalidate", {}).catch(() => undefined);
        const notes = [
          ...(hooksSkipped ? [PUSH_HOOKS_SKIPPED] : []),
          ...(labelsAdded ? [] : [LABELS_NOT_ADDED]),
        ];
        return {
          structured: {
            ...identityOf(target),
            headBranch: head,
            created,
            ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
            ...childNext(t),
          },
        };
      },
    },
    {
      name: "pull_request_update",
      title: "Update pull request",
      description:
        "Edit a PR's title, body, labels, or reviewers, close or reopen it, or set ready (false: back to draft).",
      parameters: UpdatePullRequestInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof UpdatePullRequestInput.Type, caller) => {
        if (
          input.title === undefined &&
          input.body === undefined &&
          input.ready === undefined &&
          input.state === undefined &&
          input.addLabels === undefined &&
          input.removeLabels === undefined &&
          input.requestReviewers === undefined
        ) {
          throw new McpToolError(
            "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers.",
          );
        }
        const { target, ref } = await locate(input, caller);
        if (input.title !== undefined || input.body !== undefined) {
          await deps.rpc("pullRequests.update", {
            ...ref,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          });
        }
        for (const [labels, applied] of [
          [input.addLabels, true],
          [input.removeLabels, false],
        ] as const) {
          if (labels !== undefined)
            await deps.rpc("pullRequests.setLabels", { ...ref, labels, applied });
        }
        if (input.requestReviewers !== undefined) {
          await deps.rpc("pullRequests.requestReviewers", {
            ...ref,
            reviewers: input.requestReviewers.map((name: string) => ({
              id: name,
              kind: name.includes("/") ? "team" : "user",
            })),
            requested: true,
          });
        }
        if (input.ready !== undefined) {
          await deps.rpc("pullRequests.runAction", {
            ...ref,
            action: input.ready ? "ready" : "draft",
          });
        }
        if (input.state !== undefined) {
          await deps.rpc("pullRequests.runAction", {
            ...ref,
            action: input.state === "closed" ? "close" : "reopen",
          });
        }
        return { structured: identityOf(target) };
      },
    },
    {
      name: "pull_request_respond",
      title: "Respond on pull request",
      description:
        "Reply to, resolve, or reopen a review thread. Without reviewThreadId, comment on the PR.",
      parameters: RespondInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof RespondInput.Type, caller) => {
        if (
          input.body === undefined &&
          (input.reviewThreadId === undefined || input.resolved === undefined)
        ) {
          throw new McpToolError("Pass body, or reviewThreadId with resolved.");
        }
        if (input.reviewThreadId === undefined && input.resolved !== undefined) {
          throw new McpToolError("resolved needs reviewThreadId.");
        }
        const { target, ref } = await locate(input, caller);
        const reviewThreadId = input.reviewThreadId;
        if (input.body !== undefined) {
          if (reviewThreadId === undefined) {
            await deps.rpc("pullRequests.comment", { ...ref, body: input.body });
          } else {
            await deps.rpc("pullRequests.replyToThread", {
              ...ref,
              threadId: reviewThreadId,
              body: input.body,
            });
          }
        }
        if (reviewThreadId !== undefined && input.resolved !== undefined) {
          try {
            await deps.rpc("pullRequests.setThreadResolution", {
              ...ref,
              threadId: reviewThreadId,
              resolved: input.resolved,
            });
          } catch (cause) {
            if (input.body === undefined) throw cause;
            // A retry with the body would post the reply twice.
            throw new McpToolError(
              `The reply was posted, but setting resolved failed: ${errorMessage(cause)} Retry without body.`,
            );
          }
        }
        return {
          structured: {
            ...identityOf(target),
            replied: input.body !== undefined,
            resolved: input.resolved ?? null,
          },
        };
      },
    },
    {
      name: "pull_request_review",
      title: "Review pull request",
      description:
        "Submit a review: approve, request changes, or comment, with optional line comments. Approving needs expectedHeadSha (headSha in pull_request_read). Refuses if the head moved from it.",
      parameters: ReviewInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof ReviewInput.Type, caller) => {
        if (input.verdict === "approve" && input.expectedHeadSha === undefined) {
          throw new McpToolError(
            "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.",
          );
        }
        const located = await locate(input, caller);
        if (input.expectedHeadSha !== undefined) await requireHead(located, input.expectedHeadSha);
        const lineComments = (input.comments ?? []) as ReadonlyArray<ReviewLineComment>;
        const comments: Json[] = [];
        if (lineComments.length > 0) {
          const files = patchLines(await patchOf(located));
          for (const comment of lineComments) {
            const side = comment.side ?? "new";
            const end = reviewPosition(files, comment.path, comment.line, side);
            const start =
              comment.startLine === undefined
                ? undefined
                : reviewPosition(files, comment.path, comment.startLine, side);
            if (end === null || start === null) {
              const missing =
                end !== null && comment.startLine !== undefined ? comment.startLine : comment.line;
              throw new McpToolError(
                `${comment.path} line ${missing} (${side} side) is not in this PR's diff. Comment on a changed line or one shown around it.`,
              );
            }
            comments.push({
              path: comment.path,
              position: end,
              ...(start === undefined ? {} : { startPosition: start }),
              body: comment.body,
            });
          }
        }
        await deps.rpc("pullRequests.submitReview", {
          ...located.ref,
          verdict: input.verdict,
          body: input.body ?? "",
          comments,
          ...(input.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: input.expectedHeadSha }),
        });
        return { structured: identityOf(located.target) };
      },
    },
    {
      name: "pull_request_merge",
      title: "Merge pull request",
      description:
        "Merge a PR. Refuses if the head moved from expectedHeadSha (headSha in pull_request_read).",
      parameters: MergeInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof MergeInput.Type, caller) => {
        const located = await locate(input, caller);
        const { target, ref } = located;
        if (input.stack === true) {
          // OpenSeek reads no PR stacks (pullRequests.stack is null), as upstream's answer for one.
          throw new McpToolError(
            `PR #${ref.number} is not in a stack this host can merge. Merge it without stack.`,
          );
        }
        await requireHead(located, input.expectedHeadSha);
        await deps.rpc("pullRequests.runAction", {
          ...ref,
          action: input.auto === true ? "enable-auto-merge" : "merge",
          expectedHeadSha: input.expectedHeadSha,
          ...(input.method === undefined ? {} : { mergeMethod: input.method }),
        });
        // The host has acted by now, so a failed read is not a failed merge: an error here
        // would invite a second merge.
        try {
          const after = await deps.rpc<Json>("pullRequests.summary", ref);
          return { structured: { ...identityOf(target), state: after.state ?? null } };
        } catch (cause) {
          const auto = input.auto === true;
          return {
            structured: {
              ...identityOf(target),
              state: null,
              note: `${auto ? "Auto-merge is on" : "The host accepted the merge"}, but reading the PR afterwards failed: ${errorMessage(cause)} Do not ${auto ? "enable it" : "merge"} again. pull_request_read shows its state.`,
            },
          };
        }
      },
    },
    {
      name: "ci_logs",
      title: "Read CI logs",
      description: "Read the tail of a PR's failing check logs, or one named check's.",
      parameters: CheckLogsInput,
      annotations: { ...readOnly, openWorldHint: true },
      capability: "pull-requests",
      handler: async (input: typeof CheckLogsInput.Type, caller) => {
        const located = await locate(input, caller);
        const tail = input.tailLines ?? TAIL_LINES;
        const all = (await deps.rpc<Json>("pullRequests.checks", located.ref)).checks ?? [];
        const checks = await Promise.all(
          failingOrNamed(all, input.check).map(async (check) => {
            const base = { name: String(check.name), url: check.url ?? null };
            const job = actionsJob(check.url);
            if (job === null) {
              return {
                ...base,
                log: null,
                truncated: false,
                detail:
                  "This check is not a GitHub Actions job, so its log cannot be read here. Open its url.",
              };
            }
            const result = await deps.gh(located.cwd, [
              "api",
              `repos/${located.ref.repository}/actions/jobs/${job.job}/logs`,
            ]);
            if (result.code !== 0) {
              const text = (result.stderr || result.stdout).trim();
              return {
                ...base,
                log: null,
                truncated: false,
                detail: text.split("\n")[0] || "The log could not be read.",
              };
            }
            const lines = result.stdout.replace(/\n$/, "").split("\n");
            return {
              ...base,
              log: lines.slice(-tail).join("\n"),
              truncated: lines.length > tail,
              detail: null,
            };
          }),
        );
        return { structured: { ...identityOf(located.target), checks } };
      },
    },
    {
      name: "ci_rerun",
      title: "Re-run CI",
      description: "Re-run a PR's failing checks, or one named check.",
      parameters: RerunChecksInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      capability: "pull-requests",
      handler: async (input: typeof RerunChecksInput.Type, caller) => {
        const located = await locate(input, caller);
        const all = (await deps.rpc<Json>("pullRequests.checks", located.ref)).checks ?? [];
        const checks: Array<{ name: string; rerun: boolean; detail: string | null }> = [];
        for (const check of failingOrNamed(all, input.check)) {
          const job = actionsJob(check.url);
          if (job === null) {
            checks.push({
              name: String(check.name),
              rerun: false,
              detail: "This check is not a GitHub Actions job, so it cannot be re-run here.",
            });
            continue;
          }
          const result = await deps.gh(located.cwd, [
            "api",
            "-X",
            "POST",
            `repos/${located.ref.repository}/actions/jobs/${job.job}/rerun`,
          ]);
          checks.push({
            name: String(check.name),
            rerun: result.code === 0,
            detail:
              result.code === 0
                ? null
                : (result.stderr || result.stdout).trim().split("\n")[0] ||
                  "The re-run was refused.",
          });
        }
        if (checks.some((check) => check.rerun)) {
          await deps
            .rpc("pullRequests.invalidate", { reference: located.ref })
            .catch(() => undefined);
        }
        return { structured: { ...identityOf(located.target), checks } };
      },
    },
  ];
}

type ReadCursor =
  | { readonly diff: string }
  | {
      readonly threads: number | null;
      readonly comments: number | null;
      readonly includeResolved: boolean;
    };

function readCursor(cursor: string): ReadCursor {
  const value = decodeCursor(cursor) as Json | undefined;
  const count = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) >= 0);
  if (value && typeof value === "object") {
    if (typeof value.diff === "string" && /^\d+$/.test(value.diff)) return { diff: value.diff };
    if (
      count(value.threads) &&
      count(value.comments) &&
      typeof value.includeResolved === "boolean"
    ) {
      return {
        threads: value.threads,
        comments: value.comments,
        includeResolved: value.includeResolved,
      };
    }
  }
  throw new McpToolError(CURSOR_INVALID);
}
