// Input schemas of the pull request tools (upstream apps/server/src/mcp/toolkits/pullRequests/
// tools.ts @962ed9cb), kept verbatim apart from OpenSeek's contracts.
import {
  OrchestratorMcpEnvironmentTarget,
  PositiveInt,
  PullRequestInvolvement,
  PullRequestListState,
  PullRequestMergeMethod,
  PullRequestReviewVerdict,
  PullRequestState,
  PullRequestWatchUntil,
  ThreadId,
  TrimmedNonEmptyString,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

export const PullRequestTargetInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(
    ThreadId.annotate({
      description: "Thread. Default: this thread.",
    }),
  ),
  url: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Custom HTTP(S) URLs also need repository and number.",
    }),
  ),
  repository: Schema.optional(TrimmedNonEmptyString),
  number: Schema.optional(PositiveInt),
  host: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Default: this project's host.",
    }),
  ),
});
export type PullRequestTargetInput = typeof PullRequestTargetInput.Type;

export const LinkPullRequestsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId.annotate({ description: "Thread. Default: this thread." })),
  urls: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
});

export const UnlinkPullRequestsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId.annotate({ description: "Thread. Default: this thread." })),
  states: Schema.Array(PullRequestState).check(Schema.isMinLength(1)),
});

export const ListThreadPullRequestsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId.annotate({ description: "Thread. Default: this thread." })),
  states: Schema.optional(Schema.Array(PullRequestState)),
  cursor: Schema.optional(Schema.String),
});

export const WatchPullRequestInput = Schema.Struct({
  ...PullRequestTargetInput.fields,
  until: Schema.optional(
    PullRequestWatchUntil.annotate({
      description:
        'How long this thread stays working. Omit to keep the current value; a new watch starts at "checks". "checks": until checks finish, for a PR you hand to the user. "merged": until it merges, closes or is unwatched, when you act on it yourself, such as merging after approval.',
    }),
  ),
});

export const GuideTarget = Schema.Struct({
  url: PullRequestTargetInput.fields.url,
  repository: PullRequestTargetInput.fields.repository,
  number: PullRequestTargetInput.fields.number,
  host: PullRequestTargetInput.fields.host,
});
export type GuideTarget = typeof GuideTarget.Type;

export const WriteGuidesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  pullRequests: Schema.Array(GuideTarget).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});

export const ReadGuideInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  ...GuideTarget.fields,
});

export const ThreadPullRequestInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  number: Schema.optional(PositiveInt.annotate({ description: "Default: the branch's PR." })),
  repository: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadPullRequestInput = typeof ThreadPullRequestInput.Type;

export const PullRequestReadSection = Schema.Literals([
  "body",
  "checks",
  "threads",
  "comments",
  "diff",
]);
export type PullRequestReadSection = typeof PullRequestReadSection.Type;

export const ReadPullRequestInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  include: Schema.optional(
    Schema.Array(PullRequestReadSection).annotate({
      description: "threads: unresolved review threads.",
    }),
  ),
  includeResolved: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

export const ListPullRequestsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  state: Schema.optional(PullRequestListState.annotate({ description: "Default: open." })),
  involvement: Schema.optional(PullRequestInvolvement),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

export const UpdateNames = Schema.Array(TrimmedNonEmptyString).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(25),
);

export const CreatePullRequestInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  head: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  body: Schema.String,
  base: Schema.optional(TrimmedNonEmptyString),
  draft: Schema.optional(Schema.Boolean),
  private: Schema.optional(Schema.Boolean).annotate({
    description:
      "Visible to writers only; the branch never reaches origin. Fails on a host without private PRs.",
  }),
  labels: Schema.optional(UpdateNames),
});

export const UpdatePullRequestInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  title: Schema.optional(TrimmedNonEmptyString),
  body: Schema.optional(Schema.String),
  ready: Schema.optional(Schema.Boolean),
  state: Schema.optional(Schema.Literals(["open", "closed"])),
  addLabels: Schema.optional(UpdateNames),
  removeLabels: Schema.optional(UpdateNames),
  requestReviewers: Schema.optional(
    UpdateNames.annotate({ description: "Logins, or org/team for a team." }),
  ),
});

export const RespondInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  reviewThreadId: Schema.optional(TrimmedNonEmptyString),
  body: Schema.optional(TrimmedNonEmptyString),
  resolved: Schema.optional(Schema.Boolean),
});

export const ReviewLineComment = Schema.Struct({
  path: TrimmedNonEmptyString,
  line: PositiveInt,
  startLine: Schema.optional(PositiveInt),
  side: Schema.optional(
    Schema.Literals(["new", "old"]).annotate({
      description: "Default new. old: line numbers in the base, for removed lines.",
    }),
  ),
  body: TrimmedNonEmptyString,
});
export type ReviewLineComment = typeof ReviewLineComment.Type;

export const ReviewInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  verdict: PullRequestReviewVerdict,
  expectedHeadSha: Schema.optional(TrimmedNonEmptyString),
  body: Schema.optional(Schema.String),
  comments: Schema.optional(Schema.Array(ReviewLineComment).check(Schema.isMaxLength(50))),
});

export const MergeInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  expectedHeadSha: TrimmedNonEmptyString,
  method: Schema.optional(PullRequestMergeMethod),
  auto: Schema.optional(
    Schema.Boolean.annotate({
      description: "Merge when required checks pass, including later pushes.",
    }),
  ),
  stack: Schema.optional(
    Schema.Boolean.annotate({
      description: "Merge this PR and every open stack layer below it at once.",
    }),
  ),
});

export const CheckLogsInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  check: Schema.optional(TrimmedNonEmptyString),
  tailLines: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 })).annotate({
      description: "Default: 200.",
    }),
  ),
});

export const RerunChecksInput = Schema.Struct({
  ...ThreadPullRequestInput.fields,
  check: Schema.optional(TrimmedNonEmptyString),
});
