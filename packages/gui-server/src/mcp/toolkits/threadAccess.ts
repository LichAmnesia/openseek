// Who may read and act on which thread, for the openseek_* thread tools (upstream
// apps/server/src/mcp/threadAccess.ts and McpToolAccess.ts @962ed9cb).
//
// A caller is a thread's own agent or an outside MCP client (`McpCaller.client`, whose
// threadId is `client:<sessionId>` and which has no calling thread). Any thread can be read
// by id. A write needs a client approved above read-only, or a live calling run in an
// unarchived thread, and a target thread (other than the caller's own) whose modes are no
// broader than the caller's limits: a thread's own modes, or a client's approved access
// narrowed by its request (upstream clientModeCeiling). Work a linked environment starts
// carries its `linkOrigin`; below full access it may change only work from the same link
// (upstream linkOrigin.ts).
import { createHash, randomUUID } from "node:crypto";

import { linkOriginIsFenced, type OrchestrationV2LinkOrigin } from "@openseek-gui/contracts";

import {
  formatThreadLink,
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@openseek-gui/shared/threadLinks";

import { isActiveRunStatus, type OrchStore, type ProjectDoc, type ThreadDoc } from "../../orch2/store.ts";
import { type McpCaller, type McpClientCaller, McpToolError, type RpcCall } from "../server.ts";

/** What the thread, message, attachment and worktree tools need from the environment. */
export interface ThreadToolsDeps {
  /** In-process RPC (rpc/dev.ts `callRpc`): commands, launches, search, vcs and uploads. */
  readonly rpc: RpcCall;
  /** Reads of threads and projects, and a thread's change feed for waits. */
  readonly store: Pick<OrchStore, "threads" | "projects" | "onThread">;
  /** This environment's id, for thread links. */
  readonly environmentId: string;
  /** Where agents reach this server (e.g. http://127.0.0.1:13780), for absolute upload URLs. */
  readonly origin?: () => string | undefined;
  /** The materialized server settings, for per-project defaults such as newWorktreesStartFromOrigin. */
  readonly settings?: () => unknown;
  /** Provider snapshots, to find options that set an agent's own mode (upstream refuseAgentModePick). */
  readonly providers?: () => ReadonlyArray<unknown>;
}

export type RuntimeModeName = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type InteractionModeName = "default" | "plan";

export interface CallerLimits {
  readonly runtimeMode: RuntimeModeName;
  readonly interactionMode: InteractionModeName;
}

export interface CallerContext {
  /** The calling thread; undefined for an outside MCP client, which has none. */
  readonly caller: ThreadDoc | undefined;
  readonly client: McpClientCaller | undefined;
  readonly limits: CallerLimits;
}

/** A thread agent's context: it has a calling thread. */
export interface ThreadCallerContext extends CallerContext {
  readonly caller: ThreadDoc;
}

export const fail = (message: string): never => {
  throw new McpToolError(message);
};

const LIVE_RUN = (doc: ThreadDoc) =>
  doc.runs.some((run) => isActiveRunStatus(run.status) && !(run.status === "queued" && run.queueHeld === true));

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: string): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    default:
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export const interactionModeRank = (mode: string): number => (mode === "plan" ? 0 : 1);

/**
 * The modes a client caller's writes are capped at: what it was approved with, narrowed by
 * what it asked for on this request (upstream clientModeCeiling). A read-only client never
 * reaches a write, so it maps to the lowest runtime mode.
 */
export function clientModeCeiling(client: McpClientCaller): CallerLimits {
  const approved: CallerLimits = {
    runtimeMode: client.access === "read-only" ? "approval-required" : client.access,
    interactionMode: "default",
  };
  const asked = client.narrowedTo;
  if (asked === undefined) return approved;
  return {
    runtimeMode:
      runtimeModeRank(asked.runtimeMode) < runtimeModeRank(approved.runtimeMode)
        ? (asked.runtimeMode as RuntimeModeName)
        : approved.runtimeMode,
    interactionMode:
      interactionModeRank(asked.interactionMode) < interactionModeRank(approved.interactionMode)
        ? (asked.interactionMode as InteractionModeName)
        : approved.interactionMode,
  };
}

/** The calling thread: present and not deleted; a client has none (upstream loadCaller). */
export function loadCaller(deps: ThreadToolsDeps, mcpCaller: McpCaller): CallerContext {
  if (mcpCaller.client !== undefined) {
    return { caller: undefined, client: mcpCaller.client, limits: clientModeCeiling(mcpCaller.client) };
  }
  const caller = deps.store.threads.get(mcpCaller.threadId);
  if (!caller || caller.deletedAt !== null) return fail("The calling thread was not found.");
  return {
    caller,
    client: undefined,
    limits: {
      runtimeMode: caller.runtimeMode as RuntimeModeName,
      interactionMode: caller.interactionMode as InteractionModeName,
    },
  };
}

/** upstream refuseReadOnlyClient. */
export function refuseReadOnlyClient(mcpCaller: McpCaller): void {
  if (mcpCaller.client?.access === "read-only") {
    fail("This tool changes the environment, and this MCP client was approved for read-only access.");
  }
}

/**
 * A caller that writes: a client approved above read-only, or a thread whose run is live and
 * which is unarchived (upstream writingCaller = refuseReadOnlyClient + assertLiveCaller).
 */
export function writingCaller(deps: ThreadToolsDeps, mcpCaller: McpCaller): CallerContext {
  refuseReadOnlyClient(mcpCaller);
  const context = loadCaller(deps, mcpCaller);
  if (context.caller !== undefined && (context.caller.archivedAt !== null || !LIVE_RUN(context.caller))) {
    return fail("The calling provider no longer owns an active thread run.");
  }
  return context;
}

/** Tools that act as or read the calling thread itself (upstream requireThreadScope). */
export function requireThreadCaller(deps: ThreadToolsDeps, mcpCaller: McpCaller): ThreadCallerContext {
  if (mcpCaller.client !== undefined) {
    return fail(
      "This tool acts as the calling OpenSeek thread, so it needs an agent running inside OpenSeek. This MCP client signed in from outside a thread.",
    );
  }
  return loadCaller(deps, mcpCaller) as ThreadCallerContext;
}

/** requireThreadCaller, then writingCaller (upstream actsAsCaller). */
export function actingThreadCaller(deps: ThreadToolsDeps, mcpCaller: McpCaller): ThreadCallerContext {
  requireThreadCaller(deps, mcpCaller);
  return writingCaller(deps, mcpCaller) as ThreadCallerContext;
}

/** The project a call names, or the calling thread's; a client must name one (upstream resolveProjectTarget). */
export function resolveProjectId(context: CallerContext, projectId: string | undefined): string {
  if (projectId !== undefined) return projectId;
  if (context.caller !== undefined) return context.caller.projectId;
  return fail("Pass projectId: this MCP client is not running inside an OpenSeek thread.");
}

// A peer link's approved access, not the caller's own modes, refused a target running above it.
const refusedByLinkAccess = (client: McpClientCaller | undefined, target: ThreadDoc) =>
  client?.linked === true &&
  client.access !== "read-only" &&
  runtimeModeRank(target.runtimeMode) > runtimeModeRank(client.access) &&
  (client.narrowedTo === undefined || runtimeModeRank(client.narrowedTo.runtimeMode) > runtimeModeRank(client.access));

/** A target thread whose modes are broader than the caller's is refused (upstream assertTargetWithinLimits). */
export function assertTargetWithinLimits(limits: CallerLimits, target: ThreadDoc, client?: McpClientCaller): void {
  if (
    runtimeModeRank(target.runtimeMode) > runtimeModeRank(limits.runtimeMode) ||
    interactionModeRank(target.interactionMode) > interactionModeRank(limits.interactionMode)
  ) {
    fail(
      refusedByLinkAccess(client, target)
        ? `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above the environment link's approved ${limits.runtimeMode} access, not the caller's own mode. Link the environments again with broader access to allow this. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`
        : `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
    );
  }
}

/** The link a caller acts for: the one that started its thread, or its own session (upstream callerLinkOrigin). */
export function callerLinkOrigin(context: CallerContext): OrchestrationV2LinkOrigin | undefined {
  const own = context.caller?.linkOrigin as OrchestrationV2LinkOrigin | undefined;
  if (own !== undefined) return own;
  const client = context.client;
  return client?.linked === true ? { sessionId: client.sessionId, label: client.label, access: client.access } : undefined;
}

/** `{ linkOrigin }` for work the caller starts, when it acts for a link; `{}` otherwise. */
export function linkOriginField(context: CallerContext): { linkOrigin?: OrchestrationV2LinkOrigin } {
  const origin = callerLinkOrigin(context);
  return origin === undefined ? {} : { linkOrigin: origin };
}

/** The link that fences a caller, if any: one paired below full access. */
export function fencingLinkOrigin(context: CallerContext): OrchestrationV2LinkOrigin | undefined {
  const origin = callerLinkOrigin(context);
  return origin !== undefined && linkOriginIsFenced(origin) ? origin : undefined;
}

const outsideLink = (origin: OrchestrationV2LinkOrigin, message: string): never =>
  fail(
    `This work was started from ${origin.label} through a linked environment, so ${message} A link paired with full access is not limited this way.`,
  );

/** A thread a fenced caller may change: one its own link started (upstream assertSameLink). */
export function assertSameLink(context: CallerContext, target: ThreadDoc): void {
  const origin = fencingLinkOrigin(context);
  if (origin === undefined) return;
  if ((target.linkOrigin as OrchestrationV2LinkOrigin | undefined)?.sessionId === origin.sessionId) return;
  outsideLink(origin, "it may change only threads that link started.");
}

/** Fenced work never changes what the environment already has (upstream assertNotLinked). */
export function assertNotLinked(context: CallerContext, what: string): void {
  const origin = fencingLinkOrigin(context);
  if (origin !== undefined) outsideLink(origin, `it cannot ${what}.`);
}

/**
 * upstream McpToolAccess.writesThreads: a writing caller, and each named other thread within
 * its limits and, for a fenced linked caller, started by the same link.
 */
export function writesThreads(
  deps: ThreadToolsDeps,
  mcpCaller: McpCaller,
  threadIds: ReadonlyArray<string | undefined>,
): CallerContext {
  const context = writingCaller(deps, mcpCaller);
  for (const threadId of threadIds) {
    if (threadId === undefined || threadId === mcpCaller.threadId) continue;
    const target = deps.store.threads.get(threadId);
    if (target && target.deletedAt === null) {
      assertTargetWithinLimits(context.limits, target, context.client);
      assertSameLink(context, target);
    }
  }
  return context;
}

/** A child's mode: the one asked for, never broader than the caller's (upstream resolveRuntimeMode). */
export function resolveRuntimeMode(parent: RuntimeModeName, requested: string | undefined): RuntimeModeName {
  const resolved = (requested === undefined || requested === "inherit" ? parent : requested) as RuntimeModeName;
  if (runtimeModeRank(resolved) > runtimeModeRank(parent)) {
    fail(`Child runtime mode ${resolved} is broader than parent mode ${parent}.`);
  }
  return resolved;
}

export function resolveInteractionMode(
  parent: InteractionModeName,
  requested: string | undefined,
): InteractionModeName {
  const resolved = (requested === undefined || requested === "inherit" ? parent : requested) as InteractionModeName;
  if (interactionModeRank(resolved) > interactionModeRank(parent)) {
    fail(`Child interaction mode ${resolved} is broader than parent mode ${parent}.`);
  }
  return resolved;
}

// The option id the ACP adapter applies as the agent's own session mode
// (@openseek-gui/provider-acp server/sessionConfig ACP_SESSION_MODE_OPTION_ID).
const ACP_SESSION_MODE_OPTION_ID = "_t3/session-mode";

type OptionSelection = { readonly id: string; readonly value?: unknown };

/** Every option descriptor a provider instance advertises, across its models. */
function optionDescriptors(deps: ThreadToolsDeps, instanceId: string): ReadonlyArray<{ id?: unknown; role?: unknown }> {
  const provider = (deps.providers?.() ?? []).find(
    (entry) => (entry as { instanceId?: unknown }).instanceId === instanceId,
  ) as { models?: ReadonlyArray<{ capabilities?: { optionDescriptors?: ReadonlyArray<{ id?: unknown; role?: unknown }> } | null }> } | undefined;
  return provider?.models?.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];
}

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, so only a
 * full-access caller may pick one; repeating the selection already held grants nothing new.
 */
export function refuseAgentModePick(
  deps: ThreadToolsDeps,
  input: {
    readonly callerRuntimeMode: string;
    readonly instanceId: string;
    readonly picked: ReadonlyArray<OptionSelection> | undefined;
    readonly held: ReadonlyArray<OptionSelection> | undefined;
  },
): void {
  if (input.callerRuntimeMode === "full-access") return;
  const descriptors = optionDescriptors(deps, input.instanceId);
  const pick = input.picked?.find(
    (selection) =>
      (selection.id === ACP_SESSION_MODE_OPTION_ID ||
        descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode")) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  if (pick !== undefined) {
    fail(
      `Option ${pick.id} sets the agent's own mode, which OpenSeek cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
    );
  }
}

/** OpenSeek has no linked environments: only this environment's own id is accepted. */
export function assertLocalEnvironment(deps: ThreadToolsDeps, environmentId: string | undefined): void {
  if (environmentId !== undefined && environmentId !== deps.environmentId) {
    fail(
      `OpenSeek has no linked environments, so \`${environmentId}\` cannot be reached. Omit environmentId to act in this one.`,
    );
  }
}

/** A Markdown link to the thread, as upstream's threadLinkFor writes it. */
export const threadLinkFor = (deps: ThreadToolsDeps, threadId: string, title?: string): string =>
  formatThreadLink({ environmentId: deps.environmentId as never, threadId: threadId as never }, title);

const delegatedTaskPrefix = "thread:delegated-task:";
const launchHash = /^[0-9a-f]{64}$/;
const attachedThreadContextPrefix = "thread_";

const suggestedThreadId = (threadId: string): string | null => {
  if (launchHash.test(threadId)) return `mcp:launch:${threadId}`;
  if (!threadId.startsWith(delegatedTaskPrefix)) return `mcp:${threadId}`;
  const rest = threadId.slice(delegatedTaskPrefix.length);
  if (!rest.isWellFormed()) return null;
  const encoded = encodeURIComponent(rest);
  return encoded === rest ? null : `${delegatedTaskPrefix}${encoded}`;
};

// A pasted link (bare, Markdown, or hosted) names its thread; only this environment's can be read here.
const candidateThreadIds = (threadId: string, environmentId: string): string[] => {
  if (!hasThreadLinks(threadId)) {
    const ids = [threadId];
    if (threadId.startsWith(attachedThreadContextPrefix) && threadId.length > attachedThreadContextPrefix.length) {
      ids.push(threadId.slice(attachedThreadContextPrefix.length));
    }
    return ids.flatMap((id) => {
      const suggested = suggestedThreadId(id);
      const candidates = suggested === null ? [] : [suggested];
      return id === threadId ? candidates : [id, ...candidates];
    });
  }
  const link = parseThreadLinkHref(threadId);
  const refs =
    link === null
      ? threadLinkRefs(threadId, environmentId as never)
      : threadLinkCandidates(link, environmentId as never);
  return refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId as string);
};

/**
 * A miss that names the live thread the caller probably meant: agents paste bare uuids for
 * `mcp:<uuid>` threads, `thread_` context ids, and thread links (upstream threadNotFound).
 */
export function threadNotFound(deps: ThreadToolsDeps, threadId: string, message: string): never {
  let suggested: string | null = null;
  for (const candidate of candidateThreadIds(threadId, deps.environmentId)) {
    const doc = deps.store.threads.get(candidate);
    if (doc && doc.deletedAt === null) {
      suggested = candidate;
      break;
    }
  }
  if (suggested !== null && hasThreadLinks(threadId)) {
    return fail(`\`${threadId}\` is a thread link, not a thread id. Pass \`${suggested}\` instead.`);
  }
  return fail(`${message}${suggested === null ? "" : ` Did you mean \`${suggested}\`?`}`);
}

/** The thread a tool reads, defaulting to the caller's own; a client must name one (upstream readThread). */
export function readThread(
  deps: ThreadToolsDeps,
  mcpCaller: McpCaller,
  threadId: string | undefined,
  message = "The thread was not found.",
): ThreadDoc {
  if (threadId === undefined && mcpCaller.client !== undefined) {
    return fail("Pass threadId: this MCP client is not running inside an OpenSeek thread.");
  }
  const targetId = threadId ?? mcpCaller.threadId;
  const doc = deps.store.threads.get(targetId);
  if (!doc || doc.deletedAt !== null) return threadNotFound(deps, targetId, message);
  return doc;
}

export function requireProject(deps: ThreadToolsDeps, projectId: string): ProjectDoc {
  const project = deps.store.projects.get(projectId);
  if (!project || project.deletedAt !== null) return fail(`Project ${projectId} was not found.`);
  return project;
}

/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
export function required<A>(value: A | undefined, name: string): A {
  if (value === undefined) return fail(`This action needs \`${name}\`.`);
  return value;
}

export const newCommandId = () => `mcp:${randomUUID()}`;

/** A stable id for a retried request, from the caller and its key. */
export const stableId = (parts: ReadonlyArray<string>) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** An RPC error as the agent reads it (upstream dispatchFailure keeps the orchestrator's cause). */
export function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (cause && typeof cause === "object") {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
    const detail = (cause as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail) return detail;
  }
  return String(cause);
}

/** Calls an RPC method; a failure becomes the tool's error text. */
export async function call<T = unknown>(deps: ThreadToolsDeps, method: string, payload: unknown): Promise<T> {
  try {
    return await deps.rpc<T>(method, payload);
  } catch (cause) {
    if (cause instanceof McpToolError) throw cause;
    throw new McpToolError(Array.from(errorMessage(cause)).slice(0, 1000).join(""));
  }
}

/** Dispatches one orchestration command (orchestration.dispatchCommand). */
export const dispatch = (deps: ThreadToolsDeps, command: Record<string, unknown>) =>
  call<{ sequence: number }>(deps, "orchestration.dispatchCommand", command);

// Thread and scheduled-task lists render titles on one line.
export const firstLineTitle = (title: string | undefined): string | undefined =>
  title
    ?.split(/[\r\n\u2028\u2029]/)
    .find((line) => line.trim().length > 0)
    ?.trim();
