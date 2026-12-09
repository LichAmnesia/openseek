// GitHub issues as the upstream issue contract shapes them: GraphQL for listings and detail, so
// counts, reactions, timeline events and cursors arrive in one read.
import { actor, labels, prState, reactions } from "./mapping.ts";

type Json = Record<string, any>;

export const ISSUE_CAPABILITIES = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const OPEN = { category: "open", name: "Open" } as const;
const COMPLETED = { category: "closed", name: "Completed", closeReason: "completed" } as const;
const NOT_PLANNED = { category: "closed", name: "Not planned", closeReason: "not-planned" } as const;
const DUPLICATE = { category: "closed", name: "Duplicate", closeReason: "duplicate" } as const;

/** What an issue can be moved to: open, or closed for one of the reasons GitHub records. */
export const ISSUE_STATES = [OPEN, COMPLETED, NOT_PLANNED, DUPLICATE];

/** The GraphQL `closeIssue` reason for a state name, or null for open. */
export function closeReasonFor(name: string): string | null | undefined {
  const state = ISSUE_STATES.find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  if (!state) return undefined;
  if (state.category === "open") return null;
  return state.closeReason.toUpperCase().replace("-", "_");
}

export function issueState(state: string | null | undefined, reason: string | null | undefined) {
  if (String(state ?? "").toUpperCase() !== "CLOSED") return OPEN;
  const why = String(reason ?? "").toUpperCase();
  if (why === "COMPLETED") return COMPLETED;
  if (why === "NOT_PLANNED") return NOT_PLANNED;
  if (why === "DUPLICATE") return DUPLICATE;
  return { category: "closed", name: "Closed" } as const;
}

const ACTOR = `login ... on User{name avatarUrl} ... on Bot{avatarUrl} ... on Mannequin{avatarUrl}`;
const REACTIONS = `reactionGroups{content viewerHasReacted reactors(first:5){totalCount nodes{... on User{login}}}}`;
const SUMMARY = `id number title url state stateReason createdAt updatedAt closedAt
  author{${ACTOR}}
  assignees(first:20){nodes{login name avatarUrl}}
  labels(first:30){nodes{name color description}}
  comments{totalCount}`;
const COMMENT = `id body createdAt url author{${ACTOR}} ${REACTIONS}`;

export const ISSUE_SEARCH_QUERY = `query($q:String!,$first:Int!,$after:String){
  search(query:$q,type:ISSUE,first:$first,after:$after){
    pageInfo{hasNextPage endCursor}
    nodes{... on Issue{${SUMMARY} repository{nameWithOwner}}}
  }
}`;

export const ISSUE_DETAIL_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    viewerPermission
    issue(number:$number){
      ${SUMMARY}
      body viewerCanUpdate ${REACTIONS}
      thread: comments(last:50){pageInfo{hasPreviousPage startCursor} nodes{${COMMENT}}}
      closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{number title url state isDraft repository{nameWithOwner}}}
      timelineItems(last:100,itemTypes:[CLOSED_EVENT,REOPENED_EVENT,LABELED_EVENT,UNLABELED_EVENT,ASSIGNED_EVENT,UNASSIGNED_EVENT,RENAMED_TITLE_EVENT,CROSS_REFERENCED_EVENT]){
        nodes{
          __typename
          ... on ClosedEvent{id createdAt actor{${ACTOR}} stateReason}
          ... on ReopenedEvent{id createdAt actor{${ACTOR}}}
          ... on LabeledEvent{id createdAt actor{${ACTOR}} label{name}}
          ... on UnlabeledEvent{id createdAt actor{${ACTOR}} label{name}}
          ... on AssignedEvent{id createdAt actor{${ACTOR}} assignee{... on User{login} ... on Bot{login}}}
          ... on UnassignedEvent{id createdAt actor{${ACTOR}} assignee{... on User{login} ... on Bot{login}}}
          ... on RenamedTitleEvent{id createdAt actor{${ACTOR}} currentTitle}
          ... on CrossReferencedEvent{id createdAt actor{${ACTOR}} source{
            __typename ... on Issue{number url repository{nameWithOwner}} ... on PullRequest{number url repository{nameWithOwner}}}}
        }
      }
    }
  }
}`;

export const ISSUE_COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String!){
  repository(owner:$owner,name:$name){issue(number:$number){
    comments(last:50,before:$before){pageInfo{hasPreviousPage startCursor} nodes{${COMMENT}}}
  }}
}`;

export const ISSUE_NODE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){issue(number:$number){id}}
}`;

const nodes = (connection: Json | null | undefined): Json[] =>
  (connection?.nodes ?? []).filter((node: unknown) => node != null);

export function issueSummary(raw: Json, repository: string) {
  return {
    tracker: "github",
    host: "github.com",
    scope: repository,
    key: String(raw.number),
    displayKey: `#${raw.number}`,
    title: String(raw.title ?? "").trim() || `#${raw.number}`,
    url: raw.url,
    author: actor(raw.author),
    state: issueState(raw.state, raw.stateReason),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    closedAt: raw.closedAt ?? null,
    assignees: nodes(raw.assignees).flatMap((a) => actor(a) ?? []),
    labels: labels(nodes(raw.labels)),
    commentCount: Math.max(0, raw.comments?.totalCount ?? 0),
  };
}

export const issueComment = (raw: Json) => ({
  id: raw.id,
  author: actor(raw.author),
  body: raw.body ?? "",
  createdAt: raw.createdAt,
  url: raw.url ?? null,
  reactions: reactions(raw.reactionGroups),
});

const EVENT_KINDS: Record<string, string> = {
  ClosedEvent: "closed",
  ReopenedEvent: "reopened",
  LabeledEvent: "labeled",
  UnlabeledEvent: "unlabeled",
  AssignedEvent: "assigned",
  UnassignedEvent: "unassigned",
  RenamedTitleEvent: "renamed",
  CrossReferencedEvent: "referenced",
};

export function issueEvent(raw: Json) {
  const kind = EVENT_KINDS[raw.__typename];
  if (!kind || !raw.id || !raw.createdAt) return [];
  const detail =
    raw.label?.name ??
    raw.assignee?.login ??
    raw.currentTitle ??
    (raw.stateReason ? String(raw.stateReason).toLowerCase().replace("_", " ") : null);
  const source = raw.source;
  const reference =
    kind === "referenced" && source?.number && source?.repository?.nameWithOwner
      ? {
          repository: source.repository.nameWithOwner,
          number: source.number,
          kind: source.__typename === "PullRequest" ? "pull-request" : "issue",
          url: source.url,
        }
      : undefined;
  if (kind === "referenced" && !reference) return [];
  return [
    {
      id: raw.id,
      kind,
      actor: actor(raw.actor),
      createdAt: raw.createdAt,
      detail: typeof detail === "string" && detail.trim() !== "" ? detail : null,
      ...(reference ? { reference } : {}),
    },
  ];
}

export const linkedPullRequest = (raw: Json) => ({
  repository: raw.repository?.nameWithOwner ?? "",
  number: raw.number,
  title: String(raw.title ?? "").trim() || `#${raw.number}`,
  url: raw.url,
  state: prState(raw.state),
  isDraft: raw.isDraft === true,
  closesIssue: true,
});

/** Triage and above may label, assign and close; anyone signed in may comment. */
export function viewerPermissions(permission: string | null | undefined, canUpdate: boolean) {
  const triage = ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"].includes(String(permission ?? "").toUpperCase());
  return { setState: triage || canUpdate, comment: true, edit: canUpdate, labels: triage, assignees: triage };
}

export { nodes };

/** The GitHub search string for a listing of one repository. */
export function searchQuery(
  repository: string,
  input: {
    state: string;
    involvement?: string;
    query?: string;
    labels?: readonly string[];
    assignee?: string;
    sort?: string;
  },
): string {
  const terms = [`repo:${repository}`, "is:issue"];
  if (input.state !== "all") terms.push(`is:${input.state}`);
  if (input.involvement === "assigned") terms.push("assignee:@me");
  if (input.involvement === "authored") terms.push("author:@me");
  if (input.involvement === "mentioned") terms.push("mentions:@me");
  for (const label of input.labels ?? []) terms.push(`label:"${label.replace(/"/g, "")}"`);
  if (input.assignee) terms.push(`assignee:${input.assignee.replace(/\s/g, "")}`);
  terms.push(`sort:${input.sort === "created" ? "created" : "updated"}-desc`);
  if (input.query) terms.push(input.query);
  return terms.join(" ");
}

/** A Markdown issue template: YAML front matter (name, about, title, labels, assignees) and a body. */
export function parseIssueTemplate(key: string, text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return null;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]!.toLowerCase()] = pair[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  const list = (value: string | undefined) =>
    (value ?? "")
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map((item) => item.trim().replace(/^(["'])(.*)\1$/, "$2"))
      .filter((item) => item !== "");
  const name = fields.name?.trim();
  if (!name) return null;
  return {
    key,
    name,
    about: fields.about ?? "",
    title: fields.title ?? "",
    body: match[2]!,
    labels: list(fields.labels),
    assignees: list(fields.assignees),
  };
}
