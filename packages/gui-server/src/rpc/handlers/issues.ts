// issues.*: GitHub issues for the projects whose origin is on github.com, read and changed through
// the `gh` CLI and its own sign-in. Standalone trackers (Linear, Jira) are not served, so
// issueTrackers.* reports none. Reads are cached briefly; every change clears the cache.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { IssueOperationError, IssueUnavailableError } from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";
import { REACTIONS, type ProjectRef, reactions } from "./github/mapping.ts";
import {
  ISSUE_CAPABILITIES,
  ISSUE_COMMENTS_QUERY,
  ISSUE_DETAIL_QUERY,
  ISSUE_NODE_QUERY,
  ISSUE_SEARCH_QUERY,
  ISSUE_STATES,
  closeReasonFor,
  issueComment,
  issueEvent,
  issueSummary,
  linkedPullRequest,
  nodes,
  parseIssueTemplate,
  searchQuery,
  viewerPermissions,
} from "./github/issueMapping.ts";
import { type GhRun, runGhWithInput } from "./pullRequests.ts";
import { repositorySlug } from "./sourceControl.ts";
import { git } from "./vcs.ts";

type Json = Record<string, any>;

export interface IssueOptions {
  projects: () => ProjectRef[];
  gh?: GhRun;
  cacheMs?: number;
}

/** An `IssueRef` or `IssueScopeRef` payload. */
type Ref = Json;

const HOST = "github.com";

export function createIssues(options: IssueOptions) {
  const gh = options.gh ?? runGhWithInput;
  const cacheMs = options.cacheMs ?? 20_000;
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const repoOf = new Map<string, Promise<string | null>>();

  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    return value;
  };

  const failure = (operation: string, stderr: string): never => {
    const text = stderr.trim();
    if (/executable file not found|ENOENT|command not found|No such file/i.test(text)) {
      throw new IssueUnavailableError({ reason: "tool-missing", tracker: "github" as never });
    }
    if (/gh auth login|not logged in|authentication/i.test(text)) {
      throw new IssueUnavailableError({ reason: "unauthenticated", tracker: "github" as never });
    }
    throw new IssueOperationError({
      operation,
      detail: text.split("\n")[0] || `gh failed in ${operation}.`,
      ...(/Could not resolve|not found|404/i.test(text) ? { reason: "not-found" as const } : {}),
      ...(/rate limit/i.test(text) ? { reason: "rate-limited" as const } : {}),
    });
  };

  const run = async (operation: string, cwd: string, args: string[], input?: string) => {
    const result = await gh(cwd, args, input);
    if (result.code !== 0) failure(operation, result.stderr || result.stdout);
    return result.stdout;
  };

  const graphql = async (
    operation: string,
    cwd: string,
    query: string,
    variables: Record<string, string | number | undefined>,
  ) => {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) {
      if (value === undefined) continue;
      args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    }
    const parsed = JSON.parse((await run(operation, cwd, args)) || "null") as Json;
    return (parsed?.data ?? {}) as Json;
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

  const project = (projectId: string) => {
    const found = options.projects().find((p) => p.id === projectId);
    if (!found) throw new IssueUnavailableError({ reason: "tracker-unsupported" });
    return found;
  };

  /** The project, checking the scope is on GitHub; `writable` says it is the project's own repository. */
  const target = async (ref: Ref) => {
    if (ref.tracker !== "github" || (ref.host !== undefined && ref.host.toLowerCase() !== HOST)) {
      throw new IssueUnavailableError({ reason: "tracker-unsupported", tracker: ref.tracker as never });
    }
    const p = project(ref.projectId);
    const own = await githubRepository(p);
    const [owner, name] = ref.scope.split("/");
    if (!owner || !name) {
      throw new IssueOperationError({ operation: "resolve", detail: `Not a repository: ${ref.scope}`, reason: "not-found" });
    }
    const writable = own !== null && own.toLowerCase() === ref.scope.toLowerCase();
    return { p, cwd: p.workspaceRoot, owner, name, writable };
  };

  const requireWritable = (writable: boolean, operation: string) => {
    if (!writable) {
      throw new IssueOperationError({
        operation,
        detail: "This issue is outside the project's repository, so it is read-only here.",
        reason: "read-only",
      });
    }
  };

  const number = (ref: Ref) => {
    const n = Number(ref.key);
    if (!Number.isInteger(n) || n <= 0) {
      throw new IssueOperationError({ operation: "resolve", detail: `Not an issue number: ${ref.key}`, reason: "not-found" });
    }
    return n;
  };

  const viewer = () =>
    cached("viewer", async () => {
      const result = await gh(process.cwd(), ["api", "user", "--jq", ".login"]);
      return result.code === 0 ? result.stdout.trim() || null : null;
    });

  const invalidate = () => cache.clear();

  // ---- listing ----

  async function list(input: Json) {
    const excluded = new Set<string>(input.excludeProjectIds ?? []);
    const all = options.projects().filter(
      (p) => (input.projectId === undefined || p.id === input.projectId) && !excluded.has(p.id),
    );
    const wantsGithub = input.host === undefined || String(input.host).toLowerCase() === HOST;
    const byScope = new Map<string, ProjectRef[]>();
    const errors: Json[] = [];
    if (wantsGithub) {
      await Promise.all(
        all.map(async (p) => {
          const repository = await githubRepository(p);
          if (repository === null) return;
          const key = repository.toLowerCase();
          const entry = byScope.get(key) ?? [];
          entry.push(p);
          byScope.set(key, entry);
        }),
      );
    }
    const limit = input.limit ?? 50;
    const cursors: Record<string, string> = input.cursors ?? {};
    const continuing = input.cursors !== undefined;
    const entries: Json[] = [];
    const nextCursors: Record<string, string> = {};
    const scopes: Json[] = [];
    let configured = true;
    let detail: string | null = null;

    await Promise.all(
      [...byScope.values()].map(async (projects) => {
        const owner = projects[0]!;
        const repository = (await githubRepository(owner))!;
        const cursorKey = `${HOST} ${repository}`;
        scopes.push({ projectId: owner.id, tracker: "github", host: HOST, scope: repository });
        if (continuing && cursors[cursorKey] === undefined) return;
        try {
          const data = await cached(`list:${repository}:${JSON.stringify(input)}`, () =>
            graphql("list", owner.workspaceRoot, ISSUE_SEARCH_QUERY, {
              q: searchQuery(repository, input as never),
              first: limit,
              after: cursors[cursorKey],
            }),
          );
          for (const raw of nodes(data.search)) {
            if (raw.number === undefined) continue;
            entries.push({
              ...issueSummary(raw, raw.repository?.nameWithOwner ?? repository),
              projectId: owner.id,
              projectTitle: owner.title,
            });
          }
          const page = data.search?.pageInfo;
          if (page?.hasNextPage && page.endCursor) nextCursors[cursorKey] = page.endCursor;
        } catch (error) {
          if (error instanceof IssueUnavailableError) {
            configured = false;
            detail = error.message;
          }
          for (const p of projects) {
            errors.push({
              projectId: p.id,
              projectTitle: p.title,
              message: error instanceof Error && error.message ? error.message : "Could not read issues.",
            });
          }
        }
      }),
    );

    const sortKey = input.sort === "created" ? "createdAt" : "updatedAt";
    entries.sort((a, b) => String(b[sortKey]).localeCompare(String(a[sortKey])));
    const projectCount = [...byScope.values()].reduce((sum, ps) => sum + ps.length, 0);
    const who = input.involvement && input.involvement !== "all" ? await viewer() : null;
    return {
      viewers: who ? { [HOST]: who } : {},
      trackers:
        projectCount > 0
          ? [{ tracker: "github", host: HOST, projectCount, capabilities: ISSUE_CAPABILITIES, configured, detail }]
          : [],
      entries,
      errors,
      nextCursors,
      scopes,
    };
  }

  // ---- detail ----

  const detailData = (ref: Ref, owner: string, name: string, cwd: string) =>
    cached(`detail:${ref.scope}#${ref.key}`, () =>
      graphql("detail", cwd, ISSUE_DETAIL_QUERY, { owner, name, number: number(ref) }),
    );

  async function detail(input: Json) {
    const { p, cwd, owner, name, writable } = await target(input);
    if (input.refresh) cache.delete(`detail:${input.scope}#${input.key}`);
    const data = await detailData(input, owner, name, cwd);
    const raw = data.repository?.issue;
    if (!raw) {
      throw new IssueOperationError({ operation: "detail", detail: `Issue ${input.scope}#${input.key} was not found.`, reason: "not-found" });
    }
    const permissions = viewerPermissions(data.repository?.viewerPermission, raw.viewerCanUpdate === true);
    const page = raw.thread?.pageInfo;
    return {
      ...issueSummary(raw, `${owner}/${name}`),
      projectId: p.id,
      projectTitle: p.title,
      writable,
      capabilities: ISSUE_CAPABILITIES,
      viewerPermissions: writable
        ? permissions
        : { setState: false, comment: false, edit: false, labels: false, assignees: false },
      states: writable && permissions.setState ? ISSUE_STATES : [],
      viewer: data.viewer?.login ?? null,
      body: raw.body ?? "",
      reactions: reactions(raw.reactionGroups),
      comments: nodes(raw.thread).map(issueComment),
      commentsCursor: page?.hasPreviousPage && page.startCursor ? page.startCursor : null,
      events: nodes(raw.timelineItems).flatMap(issueEvent),
      linkedPullRequests: nodes(raw.closedByPullRequestsReferences).map(linkedPullRequest),
    };
  }

  async function comments(input: Json) {
    const { cwd, owner, name } = await target(input);
    const data = await graphql("comments", cwd, ISSUE_COMMENTS_QUERY, {
      owner,
      name,
      number: number(input),
      before: input.cursor,
    });
    const connection = data.repository?.issue?.comments;
    const page = connection?.pageInfo;
    return {
      comments: nodes(connection).map(issueComment),
      nextCursor: page?.hasPreviousPage && page.startCursor ? page.startCursor : null,
    };
  }

  // ---- templates and candidates ----

  async function templates(input: Json) {
    const { cwd, writable } = await target(input);
    const empty = { templates: [], blankIssuesEnabled: true };
    if (!writable) return empty;
    const dir = join(cwd, ".github", "ISSUE_TEMPLATE");
    let files: string[];
    try {
      files = (await readdir(dir)).sort();
    } catch {
      return empty;
    }
    const found: Json[] = [];
    let blankIssuesEnabled = true;
    for (const file of files) {
      const text = await readFile(join(dir, file), "utf8").catch(() => null);
      if (text === null) continue;
      if (/^config\.ya?ml$/i.test(file)) {
        if (/^blank_issues_enabled:\s*false\b/m.test(text)) blankIssuesEnabled = false;
        continue;
      }
      if (!/\.md$/i.test(file)) continue;
      const template = parseIssueTemplate(file, text);
      if (template) found.push(template);
    }
    return { templates: found, blankIssuesEnabled };
  }

  async function candidates(input: Json) {
    const { cwd } = await target(input);
    const repository = input.scope as string;
    const [labelOut, assigneeOut] = await Promise.all([
      cached(`labels:${repository}`, () =>
        run("candidates", cwd, ["label", "list", "-R", repository, "--limit", "200", "--json", "name,color,description"]),
      ),
      cached(`assignees:${repository}`, () =>
        run("candidates", cwd, ["api", `repos/${repository}/assignees?per_page=100`]),
      ),
    ]);
    const labelRows = JSON.parse(labelOut || "[]") as Json[];
    const people = JSON.parse(assigneeOut || "[]") as Json[];
    const query = String(input.query ?? "").trim().toLowerCase();
    return {
      labels: labelRows
        .filter((l) => typeof l.name === "string" && l.name.trim() !== "")
        .map((l) => ({
          name: l.name,
          color: l.color ? `#${String(l.color).replace(/^#/, "")}` : null,
          description: l.description || null,
        })),
      assignees: people
        .filter((a) => typeof a.login === "string" && (query === "" || a.login.toLowerCase().includes(query)))
        .map((a) => ({ id: a.login, login: a.login, name: null, avatarUrl: a.avatar_url ?? null })),
      truncated: labelRows.length >= 200 || people.length >= 100,
    };
  }

  // ---- writes ----

  async function create(input: Json) {
    const { cwd, writable } = await target(input);
    requireWritable(writable, "create");
    const args = ["issue", "create", "-R", input.scope, "--title", input.title, "--body-file", "-"];
    for (const label of input.labels ?? []) args.push("--label", label);
    for (const assignee of input.assignees ?? []) args.push("--assignee", assignee);
    const out = await run("create", cwd, args, input.body ?? "");
    invalidate();
    const url = out.trim().split(/\s+/).find((word) => /\/issues\/\d+/.test(word)) ?? "";
    const key = /\/issues\/(\d+)/.exec(url)?.[1];
    if (!key) throw new IssueOperationError({ operation: "create", detail: "gh did not report the new issue." });
    return { key, displayKey: `#${key}`, url };
  }

  async function comment(input: Json) {
    const { cwd, writable } = await target(input);
    requireWritable(writable, "comment");
    if (input.audience === "internal") {
      throw new IssueOperationError({ operation: "comment", detail: "GitHub issues have no internal notes." });
    }
    if (String(input.body).trim() === "") {
      throw new IssueOperationError({ operation: "comment", detail: "A comment needs some text." });
    }
    await run("comment", cwd, ["issue", "comment", String(number(input)), "-R", input.scope, "--body-file", "-"], input.body);
    invalidate();
  }

  async function update(input: Json) {
    const { cwd, owner, name, writable } = await target(input);
    requireWritable(writable, "update");
    const n = String(number(input));
    const args = ["issue", "edit", n, "-R", input.scope];
    if (input.title !== undefined) args.push("--title", input.title);
    if (input.labels !== undefined || input.assignees !== undefined) {
      const current = (await detailData(input, owner, name, cwd)).repository?.issue ?? {};
      const diff = (now: string[], next: string[], add: string, remove: string) => {
        const has = new Set(now.map((v) => v.toLowerCase()));
        const want = new Set(next.map((v) => v.toLowerCase()));
        for (const v of next) if (!has.has(v.toLowerCase())) args.push(add, v);
        for (const v of now) if (!want.has(v.toLowerCase())) args.push(remove, v);
      };
      if (input.labels !== undefined) {
        diff(nodes(current.labels).map((l) => l.name), input.labels, "--add-label", "--remove-label");
      }
      if (input.assignees !== undefined) {
        diff(nodes(current.assignees).map((a) => a.login), input.assignees, "--add-assignee", "--remove-assignee");
      }
    }
    const hasBody = input.body !== undefined;
    if (hasBody) args.push("--body-file", "-");
    if (args.length === 5) {
      throw new IssueOperationError({ operation: "update", detail: "Nothing to change." });
    }
    await run("update", cwd, args, hasBody ? input.body : undefined);
    invalidate();
  }

  async function setState(input: Json) {
    const { cwd, owner, name, writable } = await target(input);
    requireWritable(writable, "setState");
    const reason = closeReasonFor(input.state);
    if (reason === undefined) {
      throw new IssueOperationError({ operation: "setState", detail: `Unknown state: ${input.state}` });
    }
    const id = (await graphql("setState", cwd, ISSUE_NODE_QUERY, { owner, name, number: number(input) })).repository?.issue?.id;
    if (!id) throw new IssueOperationError({ operation: "setState", detail: "Issue not found.", reason: "not-found" });
    if (reason === null) {
      await graphql("setState", cwd, "mutation($id:ID!){reopenIssue(input:{issueId:$id}){clientMutationId}}", { id });
    } else {
      await graphql(
        "setState",
        cwd,
        "mutation($id:ID!,$reason:IssueClosedStateReason!){closeIssue(input:{issueId:$id,stateReason:$reason}){clientMutationId}}",
        { id, reason },
      );
    }
    invalidate();
  }

  async function react(input: Json) {
    const { cwd, owner, name } = await target(input);
    const content = REACTIONS[input.content];
    if (!content) throw new IssueOperationError({ operation: "react", detail: `Unknown reaction: ${input.content}` });
    const subject =
      input.subjectId ??
      (await graphql("react", cwd, ISSUE_NODE_QUERY, { owner, name, number: number(input) })).repository?.issue?.id;
    if (!subject) throw new IssueOperationError({ operation: "react", detail: "Issue not found.", reason: "not-found" });
    const mutation = input.reacted ? "addReaction" : "removeReaction";
    await graphql(
      "react",
      cwd,
      `mutation($id:ID!,$content:ReactionContent!){${mutation}(input:{subjectId:$id,content:$content}){clientMutationId}}`,
      { id: subject, content },
    );
    invalidate();
  }

  const handlers: PlainHandlers = {
    "issues.list": (payload) => list(payload as Json),
    "issues.detail": (payload) => detail(payload as Json),
    "issues.comments": (payload) => comments(payload as Json),
    "issues.templates": (payload) => templates(payload as Json),
    "issues.candidates": (payload) => candidates(payload as Json),
    "issues.create": (payload) => create(payload as Json),
    "issues.comment": (payload) => comment(payload as Json),
    "issues.update": (payload) => update(payload as Json),
    "issues.setState": (payload) => setState(payload as Json),
    "issues.react": (payload) => react(payload as Json),
    // Threads are not linked to issues on this server yet.
    "issues.linkedThreads": async () => ({ threads: [] }),
  };
  return { handlers, invalidate };
}
