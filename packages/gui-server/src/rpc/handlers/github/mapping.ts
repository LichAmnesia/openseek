// GitHub's `gh --json` and GraphQL shapes mapped to the contracts' pull request types.

type Json = Record<string, any>;

export const GH_PR_LIST_FIELDS = [
  "number",
  "title",
  "url",
  "author",
  "headRefName",
  "baseRefName",
  "state",
  "isDraft",
  "mergeable",
  "createdAt",
  "updatedAt",
  "labels",
  "reviewDecision",
  "statusCheckRollup",
  "reviewRequests",
  "additions",
  "deletions",
].join(",");

export const GH_PR_VIEW_FIELDS = [
  "id",
  "number",
  "title",
  "body",
  "url",
  "author",
  "state",
  "isDraft",
  "mergeable",
  "mergeStateStatus",
  "additions",
  "deletions",
  "changedFiles",
  "headRefName",
  "headRefOid",
  "headRepository",
  "headRepositoryOwner",
  "baseRefName",
  "baseRefOid",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "mergedBy",
  "mergeCommit",
  "closedAt",
  "reviewRequests",
  "latestReviews",
  "labels",
  "statusCheckRollup",
  "reviewDecision",
  "autoMergeRequest",
  "maintainerCanModify",
  "isCrossRepository",
].join(",");

export function actor(raw: Json | null | undefined) {
  if (!raw || typeof raw.login !== "string" || raw.login.trim() === "") return null;
  return {
    login: raw.login,
    name: typeof raw.name === "string" && raw.name !== "" ? raw.name : null,
    avatarUrl:
      typeof raw.avatarUrl === "string" ? raw.avatarUrl : `https://github.com/${raw.login.replace(/\[bot\]$/, "")}.png?size=80`,
    ...(raw.is_bot === true || raw.__typename === "Bot" || /\[bot\]$/.test(raw.login) ? { isBot: true } : {}),
  };
}

export const prState = (state: string) =>
  state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";

export const mergeability = (value: string | undefined) =>
  value === "MERGEABLE" ? "mergeable" : value === "CONFLICTING" ? "conflicting" : "unknown";

export function reviewDecision(value: string | null | undefined) {
  if (value === "APPROVED") return "approved";
  if (value === "CHANGES_REQUESTED") return "changes-requested";
  if (value === "REVIEW_REQUIRED") return "review-required";
  return undefined;
}

export const labels = (raw: Json[] | undefined) =>
  (raw ?? [])
    .filter((label) => typeof label.name === "string" && label.name.trim() !== "")
    .map((label) => ({
      name: label.name,
      color: typeof label.color === "string" ? `#${label.color.replace(/^#/, "")}` : null,
      ...(label.description !== undefined ? { description: label.description || null } : {}),
    }));

/** A CheckRun or StatusContext from statusCheckRollup. */
export function check(raw: Json) {
  if (raw.__typename === "StatusContext" || raw.context !== undefined) {
    const state = String(raw.state ?? "").toUpperCase();
    return {
      name: String(raw.context || "status"),
      status:
        state === "SUCCESS" ? "success" : state === "FAILURE" || state === "ERROR" ? "failure" : "pending",
      description: typeof raw.description === "string" ? raw.description : null,
      url: typeof raw.targetUrl === "string" && raw.targetUrl !== "" ? raw.targetUrl : null,
    };
  }
  const status = String(raw.status ?? "").toUpperCase();
  const conclusion = String(raw.conclusion ?? "").toUpperCase();
  const mapped =
    status !== "COMPLETED"
      ? "pending"
      : conclusion === "SUCCESS"
        ? "success"
        : conclusion === "SKIPPED"
          ? "skipped"
          : conclusion === "NEUTRAL"
            ? "neutral"
            : conclusion === "CANCELLED"
              ? "cancelled"
              : conclusion === "ACTION_REQUIRED"
                ? "action-required"
                : "failure";
  return {
    name: String(raw.name || raw.workflowName || "check"),
    status: mapped,
    description: typeof raw.workflowName === "string" && raw.workflowName !== raw.name ? raw.workflowName : null,
    url: typeof raw.detailsUrl === "string" && raw.detailsUrl !== "" ? raw.detailsUrl : null,
  };
}

export function checksState(rollup: Json[] | undefined) {
  const checks = (rollup ?? []).map(check);
  if (checks.length === 0) return undefined;
  if (checks.some((c) => c.status === "failure" || c.status === "action-required")) return "failing";
  if (checks.some((c) => c.status === "pending")) return "pending";
  return "passing";
}

export interface ProjectRef {
  id: string;
  title: string;
  workspaceRoot: string;
}

export function listEntry(raw: Json, project: ProjectRef, repository: string, viewer: string | null) {
  const requested = (raw.reviewRequests ?? []).some(
    (request: Json) => viewer !== null && (request.login ?? request.slug) === viewer,
  );
  const decision = reviewDecision(raw.reviewDecision);
  const checks = checksState(raw.statusCheckRollup);
  return {
    provider: "github",
    host: "github.com",
    projectId: project.id,
    projectTitle: project.title,
    repository,
    number: raw.number,
    title: raw.title || `#${raw.number}`,
    url: raw.url,
    author: actor(raw.author),
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: prState(raw.state),
    isDraft: raw.isDraft === true,
    mergeability: mergeability(raw.mergeable),
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    observedAt: Date.now(),
    viewerReviewRequested: requested,
    labels: labels(raw.labels),
    ...(decision ? { reviewDecision: decision } : {}),
    ...(checks ? { checksState: checks } : {}),
  };
}

export const GITHUB_ACTIONS = [
  "merge",
  "ready",
  "draft",
  "close",
  "reopen",
  "delete-branch",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
] as const;

export const GITHUB_CAPABILITIES = {
  diff: true,
  comment: true,
  actions: [...GITHUB_ACTIONS],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  reactions: true,
  viewedFiles: "host",
  review: { inlineComment: true, rangeComment: true, reply: true, resolve: true, verdicts: ["comment", "approve", "request-changes"] },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  stacks: false,
  labels: true,
  mentions: false,
  referenceSigils: ["#"],
};

/** Classifies a changed file by its path for the change breakdown. */
export function fileKind(path: string): "code" | "tests" | "mocks" | "generated" | "docs" {
  const lower = path.toLowerCase();
  if (/(^|\/)(__mocks__|mocks?|fixtures?|__fixtures__)\//.test(lower) || /\.mock\.[a-z]+$/.test(lower)) return "mocks";
  if (/(^|\/)(tests?|__tests__|spec)\//.test(lower) || /\.(test|spec)\.[a-z]+$/.test(lower) || /_test\.(go|py|rs)$/.test(lower)) {
    return "tests";
  }
  if (
    /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|go\.sum|poetry\.lock)$/.test(lower) ||
    /(^|\/)(dist|build|generated|__generated__)\//.test(lower) ||
    /\.(min\.js|pb\.go|snap)$/.test(lower)
  ) {
    return "generated";
  }
  if (/\.(md|mdx|rst|txt|adoc)$/.test(lower) || /(^|\/)docs?\//.test(lower)) return "docs";
  return "code";
}

export const REACTIONS: Record<string, string> = {
  "thumbs-up": "THUMBS_UP",
  "thumbs-down": "THUMBS_DOWN",
  laugh: "LAUGH",
  hooray: "HOORAY",
  confused: "CONFUSED",
  heart: "HEART",
  rocket: "ROCKET",
  eyes: "EYES",
};
const REACTION_NAMES = Object.fromEntries(Object.entries(REACTIONS).map(([k, v]) => [v, k]));

export function reactions(groups: Json[] | undefined) {
  return (groups ?? [])
    .filter((group) => (group.reactors?.totalCount ?? 0) > 0 && REACTION_NAMES[group.content])
    .map((group) => ({
      content: REACTION_NAMES[group.content],
      count: group.reactors.totalCount,
      actors: (group.reactors.nodes ?? []).map((n: Json) => n.login).filter((l: unknown) => typeof l === "string"),
      viewerHasReacted: group.viewerHasReacted === true,
    }));
}

/** GraphQL for the parts `gh pr view` doesn't give: threads, reactions, node ids. */
export const ACTIVITY_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id
    reactionGroups{content viewerHasReacted reactors(first:5){totalCount nodes{... on User{login}}}}
    comments(first:100){totalCount nodes{id author{login ... on User{name avatarUrl}} body createdAt lastEditedAt url viewerCanUpdate
      reactionGroups{content viewerHasReacted reactors(first:5){totalCount nodes{... on User{login}}}}}}
    reviews(first:100){nodes{id author{login ... on User{name avatarUrl}} body state submittedAt url viewerCanUpdate}}
    reviewThreads(first:100){totalCount nodes{id path line diffSide isResolved isOutdated viewerCanResolve
      comments(first:50){totalCount nodes{id author{login ... on User{name avatarUrl}} body createdAt lastEditedAt url viewerCanUpdate
        pullRequestReview{url}
        reactionGroups{content viewerHasReacted reactors(first:5){totalCount nodes{... on User{login}}}}}}}}
    commits(last:100){nodes{commit{oid messageHeadline committedDate additions deletions changedFilesIfAvailable
      authors(first:5){nodes{name user{login avatarUrl}}}}}}
  }}
}`;

export function activityFrom(data: Json) {
  const pr = data.repository.pullRequest;
  const comments = [
    ...pr.comments.nodes.map((c: Json) => ({
      id: c.id,
      kind: "issue-comment",
      author: actor(c.author),
      body: c.body ?? "",
      createdAt: c.createdAt,
      editedAt: c.lastEditedAt ?? null,
      url: c.url ?? null,
      path: null,
      reviewState: null,
      reactions: reactions(c.reactionGroups),
      canEdit: c.viewerCanUpdate === true,
    })),
    ...pr.reviews.nodes
      .filter((r: Json) => (r.body ?? "").trim() !== "" || r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")
      .map((r: Json) => ({
        id: r.id,
        kind: "review",
        author: actor(r.author),
        body: r.body ?? "",
        createdAt: r.submittedAt ?? new Date().toISOString(),
        url: r.url ?? null,
        path: null,
        reviewState: r.state ?? null,
        canEdit: r.viewerCanUpdate === true,
      })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const reviewThreads = pr.reviewThreads.nodes
    .filter((t: Json) => typeof t.path === "string" && t.path !== "")
    .map((t: Json) => ({
      id: t.id,
      path: t.path,
      line: typeof t.line === "number" && t.line > 0 ? t.line : null,
      side: t.diffSide === "LEFT" ? "left" : "right",
      isResolved: t.isResolved === true,
      isOutdated: t.isOutdated === true,
      comments: t.comments.nodes.map((c: Json) => ({
        id: c.id,
        author: actor(c.author),
        body: c.body ?? "",
        createdAt: c.createdAt,
        editedAt: c.lastEditedAt ?? null,
        url: c.url ?? null,
        reviewUrl: c.pullRequestReview?.url ?? null,
        reactions: reactions(c.reactionGroups),
        canEdit: c.viewerCanUpdate === true,
      })),
      commentCount: t.comments.totalCount,
      canResolve: t.viewerCanResolve === true,
    }));
  const commits = pr.commits.nodes.map((node: Json) => {
    const c = node.commit;
    const authors = (c.authors?.nodes ?? [])
      .map((a: Json) => actor(a.user ? { ...a.user, name: a.name } : null))
      .filter((a: unknown) => a !== null);
    return {
      oid: c.oid,
      messageHeadline: c.messageHeadline ?? "",
      committedDate: c.committedDate,
      ...(typeof c.additions === "number" ? { additions: c.additions } : {}),
      ...(typeof c.deletions === "number" ? { deletions: c.deletions } : {}),
      ...(typeof c.changedFilesIfAvailable === "number" ? { changedFiles: c.changedFilesIfAvailable } : {}),
      ...(authors.length > 0 ? { authors } : {}),
    };
  });
  return {
    nodeId: pr.id as string,
    viewer: data.viewer?.login as string | undefined,
    activity: {
      comments,
      commentCount: pr.comments.totalCount + comments.filter((c) => c.kind === "review").length,
      commentsTruncated: pr.comments.totalCount > pr.comments.nodes.length,
      reviewThreadsTruncated: pr.reviewThreads.totalCount > pr.reviewThreads.nodes.length,
      reviewThreads,
      commits,
      reactions: reactions(pr.reactionGroups),
    },
  };
}
