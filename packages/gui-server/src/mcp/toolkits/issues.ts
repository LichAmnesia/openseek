// Issue tools for a thread's agents (upstream apps/server/src/mcp/toolkits/issues @962ed9cb):
// list, read, file, comment on and move issues, and link them to threads. Reads and changes go
// through OpenSeek's issues.* RPC handlers (GitHub issues via `gh`); links are thread state,
// changed with thread.issue.* commands.
import {
  IssueCommentAudience,
  IssueListState,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { type McpCaller, type McpToolDefinition, McpToolError, type RpcCall } from "../server.ts";
import {
  type CommandRun,
  GITHUB_HOST,
  type ToolkitProject,
  type ToolkitThread,
  commandId,
  githubRepositories,
  requireThreadOf,
  sameRepository,
} from "./pullRequestSupport.ts";

type Json = Record<string, any>;

export interface IssueToolsDeps {
  /** In-process RPC: issues.* and orchestration.dispatchCommand. */
  readonly rpc: RpcCall;
  readonly thread: (threadId: string) => ToolkitThread | undefined;
  readonly projects: () => ReadonlyArray<ToolkitProject>;
  /** Reads each project's origin, to find its GitHub repository. */
  readonly git: CommandRun;
}

/**
 * Either the issue's URL, or its key within a project's tracker. A key alone is read through the
 * project named, or the caller's own thread's project; a URL is read through whichever project
 * here is a checkout of that repository, read-only when none is.
 */
export const IssueTargetInput = Schema.Struct({
  url: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "The issue's web URL. Preferred when you have it.",
    }),
  ),
  key: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "The issue's key in the project's tracker, such as its number.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Project whose tracker holds key. Defaults to this thread's project.",
    }),
  ),
});
type IssueTargetInput = typeof IssueTargetInput.Type;

const ThreadTargetInput = Schema.Struct({
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Thread to act on. Omit for this thread." }),
  ),
});

const ListIssuesInput = Schema.Struct({
  projectId: Schema.optional(
    ProjectId.annotate({ description: "Defaults to this thread's project." }),
  ),
  state: Schema.optional(IssueListState.annotate({ description: "Defaults to open." })),
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Free text the tracker matches itself.",
    }),
  ),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursors: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const CreateIssueInput = Schema.Struct({
  projectId: Schema.optional(
    ProjectId.annotate({ description: "Defaults to this thread's project." }),
  ),
  scope: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "A bound team or repository, such as OPS. Defaults to the project's first.",
    }),
  ),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
  labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
  assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
});

const CommentInput = Schema.Struct({
  ...IssueTargetInput.fields,
  body: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)),
  audience: Schema.optional(
    IssueCommentAudience.annotate({
      description:
        "Defaults to internal. public replies to the customer; set it only when the user asked to reply to them.",
    }),
  ),
});

const SetStateInput = Schema.Struct({
  ...IssueTargetInput.fields,
  state: TrimmedNonEmptyString.annotate({
    description: "A state name from read_issue's states.",
  }),
});

const LinkInput = Schema.Struct({ ...IssueTargetInput.fields, ...ThreadTargetInput.fields });

const ISSUE_URL = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)(?:[/?#].*)?$/i;

const TARGET_INCOMPLETE =
  "Pass either url, or key (with projectId when not running inside an OpenSeek thread).";
const projectNotFound = (projectId: string) =>
  `Project ${projectId} was not found or has no issue tracker.`;

/** A resolved reference, with whether its project may change it. */
interface ResolvedTarget {
  readonly projectId: string;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly url: string | null;
  readonly writable: boolean;
}

const sameIssue = (link: Json, target: ResolvedTarget) =>
  String(link.tracker) === target.tracker &&
  String(link.host).toLowerCase() === target.host.toLowerCase() &&
  String(link.scope).toLowerCase() === target.scope.toLowerCase() &&
  String(link.key).trim() === target.key;

/** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
const identityOf = (target: ResolvedTarget) => ({
  projectId: target.projectId,
  tracker: target.tracker,
  host: target.host,
  scope: target.scope,
  key: target.key,
  ...(target.url === null ? {} : { url: target.url }),
});

const refOf = (target: ResolvedTarget) => ({
  projectId: target.projectId,
  tracker: target.tracker,
  host: target.host,
  scope: target.scope,
  key: target.key,
});

const writeAnnotations = (idempotent: boolean, destructive = false, openWorld = true) => ({
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: idempotent,
  openWorldHint: openWorld,
});

export function issueTools(deps: IssueToolsDeps): McpToolDefinition[] {
  const repositoryOf = githubRepositories(deps.git);
  const project = (projectId: string) => deps.projects().find((p) => p.id === projectId);
  const callerProjectId = (caller: McpCaller) => deps.thread(caller.threadId)?.projectId;

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const projectScope = async (caller: McpCaller, requested: string | undefined, scope?: string) => {
    const projectId = requested ?? callerProjectId(caller);
    if (projectId === undefined) {
      throw new McpToolError(
        "Pass projectId: this MCP client is not running inside an OpenSeek thread.",
      );
    }
    const p = project(projectId);
    const own = p ? await repositoryOf(p) : null;
    if (!p || own === null) throw new McpToolError(projectNotFound(projectId));
    return { projectId: p.id, tracker: "github", host: GITHUB_HOST, scope: scope ?? own };
  };

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * repository, or the caller's thread's project.
   */
  const resolveTarget = async (
    input: IssueTargetInput,
    caller: McpCaller,
  ): Promise<ResolvedTarget> => {
    if (input.url !== undefined) {
      const match = ISSUE_URL.exec(input.url);
      if (!match) {
        throw new McpToolError(`This is not a recognised issue URL: ${input.url.slice(0, 200)}`);
      }
      const host = match[1]!.toLowerCase();
      const scope = match[2]!;
      const key = match[3]!;
      if (host !== GITHUB_HOST) {
        throw new McpToolError(`OpenSeek reads issues on ${GITHUB_HOST} only, not ${host}.`);
      }
      const preferred = input.projectId ?? callerProjectId(caller);
      const candidates = [
        ...(preferred === undefined ? [] : [project(preferred)].filter((p) => p !== undefined)),
        ...deps.projects().filter((p) => p.id !== preferred),
      ];
      let owner: ToolkitProject | undefined;
      for (const candidate of candidates) {
        const own = await repositoryOf(candidate);
        if (own !== null && sameRepository(own, scope)) {
          owner = candidate;
          break;
        }
      }
      // An issue outside every project's repository is read, not changed, through the preferred one.
      const reader = owner ?? (preferred === undefined ? undefined : project(preferred));
      if (reader === undefined) {
        throw new McpToolError(
          preferred === undefined
            ? "Pass projectId: this MCP client is not running inside an OpenSeek thread."
            : projectNotFound(preferred),
        );
      }
      return {
        projectId: reader.id,
        tracker: "github",
        host,
        scope,
        key,
        url: `https://${host}/${scope}/issues/${key}`,
        writable: owner !== undefined,
      };
    }
    if (input.key === undefined) throw new McpToolError(TARGET_INCOMPLETE);
    const scope = await projectScope(caller, input.projectId);
    return { ...scope, key: input.key.replace(/^#/, ""), url: null, writable: true };
  };

  const thread = (caller: McpCaller, requested: string | undefined) =>
    requireThreadOf(deps.thread, requested ?? caller.threadId);

  const listThreadIssues = (t: ToolkitThread) => ({
    issues: (t.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  });

  return [
    {
      name: "list_issues",
      title: "List issues",
      description:
        "List issues in a project's tracker, newest updated first. Pass the returned nextCursors as cursors for the next page.",
      parameters: ListIssuesInput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "issues",
      handler: async (input: typeof ListIssuesInput.Type, caller) => {
        const { projectId } = await projectScope(caller, input.projectId);
        const result = await deps.rpc<Json>("issues.list", {
          projectId,
          state: input.state ?? "open",
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          structured: {
            issues: ((result.entries ?? []) as Json[]).map((entry) => ({
              projectId: entry.projectId,
              tracker: entry.tracker,
              host: entry.host,
              scope: entry.scope,
              key: entry.key,
              url: entry.url,
              displayKey: entry.displayKey,
              title: entry.title,
              state: entry.state,
              author: entry.author?.login ?? null,
              assignees: ((entry.assignees ?? []) as Json[]).map((actor) => actor.login),
              labels: ((entry.labels ?? []) as Json[]).map((label) => label.name),
              updatedAt: entry.updatedAt,
              commentCount: entry.commentCount ?? 0,
            })),
            nextCursors: result.nextCursors ?? {},
            errors: ((result.errors ?? []) as Json[]).map((error) => ({
              projectId: error.projectId,
              message: error.message,
            })),
          },
        };
      },
    },
    {
      name: "read_issue",
      title: "Read issue",
      description:
        "Read an issue: body, state, labels, assignees, recent comments and linked pull requests. Pass its url, or its key.",
      parameters: IssueTargetInput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "issues",
      handler: async (input: IssueTargetInput, caller) => {
        const target = await resolveTarget(input, caller);
        const detail = await deps.rpc<Json>("issues.detail", refOf(target));
        return {
          structured: {
            ...identityOf(target),
            url: target.url ?? detail.url,
            displayKey: detail.displayKey,
            title: detail.title,
            state: detail.state,
            writable: detail.writable === true,
            capabilities: detail.capabilities,
            states: detail.states ?? [],
            author: detail.author?.login ?? null,
            assignees: ((detail.assignees ?? []) as Json[]).map((actor) => actor.login),
            labels: ((detail.labels ?? []) as Json[]).map((label) => label.name),
            createdAt: detail.createdAt,
            updatedAt: detail.updatedAt,
            closedAt: detail.closedAt ?? null,
            body: detail.body ?? "",
            comments: ((detail.comments ?? []) as Json[]).map((comment) => ({
              id: comment.id,
              author: comment.author?.login ?? null,
              body: comment.body,
              createdAt: comment.createdAt,
              ...(comment.internal === true ? { internal: true } : {}),
            })),
            commentsTruncated:
              (detail.commentsCursor ?? null) !== null || detail.commentsUnavailable === true,
            linkedPullRequests: ((detail.linkedPullRequests ?? []) as Json[]).map(
              (pullRequest) => ({
                url: pullRequest.url,
                title: pullRequest.title,
                state: pullRequest.state,
                closesIssue: pullRequest.closesIssue === true,
              }),
            ),
          },
        };
      },
    },
    {
      name: "create_issue",
      title: "Create issue",
      description: "File an issue in a project's tracker.",
      parameters: CreateIssueInput,
      annotations: writeAnnotations(false),
      capability: "issues",
      handler: async (input: typeof CreateIssueInput.Type, caller) => {
        const scope = await projectScope(caller, input.projectId, input.scope);
        const created = await deps.rpc<Json>("issues.create", {
          ...scope,
          title: input.title,
          body: input.body ?? "",
          labels: input.labels ?? [],
          assignees: input.assignees ?? [],
        });
        return {
          structured: {
            ...scope,
            key: created.key,
            url: created.url,
            displayKey: created.displayKey,
          },
        };
      },
    },
    {
      name: "comment_on_issue",
      title: "Comment on issue",
      description:
        "Post a comment on an issue. On a Jira Service Management issue it is an internal note the customer never sees unless audience is public. Never resend a refused internal note as public.",
      parameters: CommentInput,
      annotations: writeAnnotations(false),
      capability: "issues",
      handler: async (input: typeof CommentInput.Type, caller) => {
        const target = await resolveTarget(input, caller);
        await deps.rpc("issues.comment", {
          ...refOf(target),
          body: input.body,
          ...(input.audience === undefined ? {} : { audience: input.audience }),
        });
        return { structured: identityOf(target) };
      },
    },
    {
      name: "set_issue_state",
      title: "Set issue state",
      description: "Move an issue to one of its states. read_issue lists them under states.",
      parameters: SetStateInput,
      annotations: writeAnnotations(true),
      capability: "issues",
      handler: async (input: typeof SetStateInput.Type, caller) => {
        const target = await resolveTarget(input, caller);
        await deps.rpc("issues.setState", { ...refOf(target), state: input.state });
        return { structured: identityOf(target) };
      },
    },
    {
      name: "link_issue",
      title: "Link issue to thread",
      description:
        "Link an issue to a thread so OpenSeek shows it beside the thread. Link every issue you work on or file.",
      parameters: LinkInput,
      annotations: writeAnnotations(true, false, false),
      capability: "issues",
      handler: async (input: typeof LinkInput.Type, caller) => {
        const t = thread(caller, input.threadId);
        const projectId = input.projectId ?? t.projectId;
        const target = await resolveTarget({ ...input, projectId: projectId as never }, caller);
        // A project that only lent its tracker to read the issue does not own the link: the
        // asked-for project's issues would never show it.
        if (!target.writable && target.projectId !== projectId) {
          throw new McpToolError(
            `Project ${projectId} has no ${target.host} issue tracker for ${target.scope}.`,
          );
        }
        if ((t.issues ?? []).some((link) => sameIssue(link, target))) {
          const existing = (t.issues ?? []).find((link) => sameIssue(link, target))!;
          return { structured: { ...identityOf(target), url: existing.url, alreadyLinked: true } };
        }
        // Reading the issue proves it exists and names it for the thread's row.
        const issue = await deps.rpc<Json>("issues.detail", refOf(target));
        const url = target.url ?? String(issue.url);
        await deps.rpc("orchestration.dispatchCommand", {
          type: "thread.issue.link",
          commandId: commandId("mcp-issue-link", t.id),
          threadId: t.id,
          ...refOf(target),
          url,
          displayKey: issue.displayKey,
          title: issue.title,
          source: "agent",
        });
        return { structured: { ...identityOf(target), url, alreadyLinked: false } };
      },
    },
    {
      name: "unlink_issue",
      title: "Unlink issue from thread",
      description: "Remove an issue link from a thread. The issue itself is not changed.",
      parameters: LinkInput,
      annotations: writeAnnotations(true, true, false),
      capability: "issues",
      handler: async (input: typeof LinkInput.Type, caller) => {
        const t = thread(caller, input.threadId);
        const target = await resolveTarget(
          { ...input, projectId: (input.projectId ?? t.projectId) as never },
          caller,
        );
        const existing = (t.issues ?? []).find((link) => sameIssue(link, target));
        if (existing === undefined)
          return { structured: { ...identityOf(target), wasLinked: false } };
        await deps.rpc("orchestration.dispatchCommand", {
          type: "thread.issue.unlink",
          commandId: commandId("mcp-issue-unlink", t.id),
          threadId: t.id,
          tracker: existing.tracker,
          host: existing.host,
          scope: existing.scope,
          key: existing.key,
        });
        return { structured: { ...identityOf(target), url: existing.url, wasLinked: true } };
      },
    },
    {
      name: "list_thread_issues",
      title: "List thread issues",
      description: "List the issues linked to a thread.",
      parameters: ThreadTargetInput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "issues",
      handler: async (input: typeof ThreadTargetInput.Type, caller) => ({
        structured: listThreadIssues(thread(caller, input.threadId)),
      }),
    },
  ];
}
