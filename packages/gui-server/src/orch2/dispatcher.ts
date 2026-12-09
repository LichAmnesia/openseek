// Applies upstream OrchestrationV2 commands to the OrchStore and drives runs.
//
// One run per thread at a time: a message sent while a run is active queues behind it, in
// order. A run's provider work goes through a `TurnRunner` (openseek runSession in production,
// a fake in tests). Unknown commands fail typed, never silently succeed.
import { OrchestrationV2DispatchCommandError } from "@openseek-gui/contracts";
import { remapComposerContextAttachments } from "@openseek-gui/shared/composerContextReferences";

import type { Checkpointer } from "./checkpoints.ts";
import { ORGANIZATION_COMMANDS, organize } from "./threadOrganization.ts";
import { providerText } from "./promptContext.ts";
import { applyLinkCommand, LINK_COMMANDS } from "./threadLinks.ts";
import { forkThread, mergeBack, rollbackThread } from "./threadRewind.ts";
import { CommandOutputHub } from "./commandOutput.ts";
import { threadTitleContext } from "./threadTitles.ts";
import { mcpAppContextText } from "./mcpApps.ts";
import { afterGoalRun, applyGoalCommand } from "./goals.ts";
import { finishedToolFields, startedToolFields, type ToolOutcome } from "./toolItems.ts";
import {
  isActiveRunStatus,
  type Json,
  type OrchStore,
  type RunDoc,
  type RunUsage,
  type ThreadDoc,
} from "./store.ts";

export interface TurnRunRequest {
  readonly threadId: string;
  readonly runId: string;
  /** The provider instance the run uses (openseek, codex, claudeAgent, …). */
  readonly providerInstanceId?: string;
  readonly text: string;
  readonly model: string;
  readonly history: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>;
  readonly cwd: string | undefined;
  readonly runtimeMode?: string;
  readonly interactionMode?: string;
  readonly signal: AbortSignal;
  readonly onText: (delta: string) => void;
  readonly onReasoning?: (delta: string) => void;
  readonly onToolCall?: (call: { readonly id: string; readonly name: string; readonly input: unknown }) => void;
  readonly onToolResult?: (result: { readonly id: string; readonly name: string; readonly result: ToolOutcome }) => void;
  /** Live output of a running command call (never persisted). */
  readonly onToolOutput?: (output: { readonly id: string; readonly chunk: string }) => void;
  /**
   * The runner's own conversation state (opaque here): what it handed back last run, so tool
   * calls and their results carry into the next turn. Unset on a thread's first run.
   */
  readonly wire?: unknown;
  readonly onWire?: (wire: unknown) => void;
  /** The chat attachments sent with this message (ids, names, types). */
  readonly attachments?: ReadonlyArray<Json>;
  /**
   * Asks the user to approve one agent action; resolves with their decision ("decline" when
   * nobody answers in time, "cancel" when the run stops first).
   */
  readonly requestApproval?: (ask: ApprovalAsk) => Promise<ApprovalDecision>;
  /** The run's token usage so far (the Usage page counts it). */
  readonly onUsage?: (usage: RunUsage) => void;
}

export interface ApprovalAsk {
  readonly kind: "command" | "file-change" | "permission";
  /** What the agent wants to do: the command line, or the file it changes. */
  readonly prompt: string;
  readonly reason?: string;
}

export type ApprovalDecision = "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";

/** How long an approval waits for the user before it counts as declined. */
export const APPROVAL_TIMEOUT_MS = 30 * 60_000;

export type TurnRunOutcome =
  | { readonly status: "completed" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly error: string };

export interface TurnRunner {
  run(request: TurnRunRequest): Promise<TurnRunOutcome>;
}

type Command = Json & { readonly type: string; readonly commandId: string };

const now = () => new Date().toISOString();

/** Who answers question cards the dispatcher does not own; false passes. */
export interface UserInputAnswerer {
  respond(
    threadId: string,
    requestId: string,
    answers: Record<string, unknown> | undefined,
    attachmentsByQuestionId?: Record<string, Json[]>,
  ): boolean;
  dismiss(threadId: string, requestId: string): boolean;
}

export class Dispatcher {
  private readonly controllers = new Map<string, AbortController>();
  /** Open approvals by request id: who waits on the answer. */
  private readonly approvals = new Map<string, (decision: ApprovalDecision) => void>();
  approvalTimeoutMs = APPROVAL_TIMEOUT_MS;
  /** Settles when the thread's current drain loop ends; tests await it. */
  private readonly draining = new Map<string, Promise<void>>();

  constructor(
    private readonly store: OrchStore,
    private readonly runner: TurnRunner,
    private readonly checkpointer?: Checkpointer,
    /** Moves uploaded attachments to the thread; returns them as the message keeps them. */
    private readonly claimAttachments?: (threadId: string, attachments: Json[]) => Json[],
  ) {}

  /** Writes a thread's title from its messages; unset means threads keep the title they were given. */
  private titleGenerator?: (doc: ThreadDoc, request: { message: string; previousTitle?: string }) => Promise<string | null>;

  /** Gives a finished tool row more output (an MCP app's reference); null leaves it. */
  private toolResultDecorator?: (threadId: string, item: Json) => Promise<Json | null>;

  /** Told when a run starts and when it ends (prompt suggestions sample a finished run). */
  private runObserver?: (doc: ThreadDoc, run: RunDoc, phase: "started" | "finished") => void;

  /** Question cards (orch2/userQuestions.ts) answered through `runtime-request.respond`. */
  private userInput?: UserInputAnswerer;

  /** An administrator's managed policy: the runtime-mode ceiling and the drivers that may run. */
  private policy?: { runtimeModeDenial(mode: string): string | undefined; clampRuntimeMode(mode: string): string; runDenial(instanceId: string): string | undefined };

  setPolicy(policy: NonNullable<Dispatcher["policy"]>): void {
    this.policy = policy;
  }

  setUserInput(userInput: UserInputAnswerer): void {
    this.userInput = userInput;
  }

  setRunObserver(observe: (doc: ThreadDoc, run: RunDoc, phase: "started" | "finished") => void): void {
    this.runObserver = observe;
  }

  setToolResultDecorator(decorate: (threadId: string, item: Json) => Promise<Json | null>): void {
    this.toolResultDecorator = decorate;
  }

  setTitleGenerator(
    generate: (doc: ThreadDoc, request: { message: string; previousTitle?: string }) => Promise<string | null>,
  ): void {
    this.titleGenerator = generate;
  }

  /** Runs one title generation; the shell shows it pending, then its outcome. */
  private generateTitle(doc: ThreadDoc, requestId: string, kind: "initial" | "regenerate"): boolean {
    const generate = this.titleGenerator;
    if (!generate) return false;
    const messages = doc.items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .map((item) => ({ role: item.type === "user_message" ? ("user" as const) : ("assistant" as const), text: String(item.text ?? "") }));
    const message =
      kind === "initial" ? (messages.find((entry) => entry.role === "user")?.text ?? "") : threadTitleContext(messages);
    if (!message.trim()) return false;
    doc.titleRegeneration = { requestId, startedAt: now() };
    const previousTitle = doc.title;
    void generate(doc, { message, ...(kind === "regenerate" ? { previousTitle } : {}) })
      .then(
        (title) => {
          // A rename while it ran wins over the generated title.
          if (title && title !== previousTitle && doc.title === previousTitle && (kind === "regenerate" || doc.titleRenamed !== true)) {
            doc.title = title;
            return { status: "renamed" as const };
          }
          return { status: "unchanged" as const };
        },
        (error: unknown) => ({
          status: "failed" as const,
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        }),
      )
      .then((outcome) => {
        if (doc.titleRegeneration?.requestId !== requestId) return;
        doc.titleRegeneration = null;
        doc.lastTitleRegeneration = { ...outcome, requestId, completedAt: now() };
        if (this.store.threads.get(doc.id) === doc) this.store.commitThread(doc);
      });
    return true;
  }

  /** Live output of running commands, for expanded command rows. */
  readonly commandOutput = new CommandOutputHub(({ threadId, itemId }) => {
    const item = this.store.threads.get(threadId)?.items.find((candidate) => candidate.id === itemId);
    if (!item) return null;
    return {
      running: item.status === "running",
      ...(typeof item.output === "string" ? { output: item.output } : {}),
    };
  });

  /**
   * Snapshots the thread's folder as its next checkpoint: the baseline (no run) before the
   * first run, then one per finished run, numbered by app run count as upstream's are.
   */
  private async checkpoint(doc: ThreadDoc, run: RunDoc | null, cwd: string | undefined): Promise<void> {
    if (!this.checkpointer || !cwd) return;
    const scopeId = `${doc.id}-scope`;
    doc.checkpointScopes ??= [];
    doc.checkpoints ??= [];
    if (doc.checkpointScopes.length === 0) {
      doc.checkpointScopes.push({
        id: scopeId,
        threadId: doc.id,
        runId: null,
        nodeId: `${doc.id}-root`,
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd,
        createdAt: now(),
      });
    }
    const ordinal = doc.checkpoints.length;
    // After a rewind the next turn follows the checkpoint it rewound to, not the stale ones.
    const previous = doc.checkpoints.findLast((c) => c.status !== "stale");
    let ref: string | null = null;
    try {
      ref = await this.checkpointer.capture(cwd, `refs/openseek/checkpoints/${doc.id}/${ordinal}`);
    } catch {
      ref = null;
    }
    const files =
      ref && previous && previous.status === "ready"
        ? await this.checkpointer.files(cwd, String(previous.ref), ref).catch(() => [])
        : [];
    doc.checkpoints.push({
      id: `${doc.id}-ckpt-${ordinal}`,
      threadId: doc.id,
      scopeId,
      runId: run?.id ?? null,
      nodeId: `${doc.id}-root`,
      parentCheckpointId: previous ? previous.id : null,
      ordinalWithinScope: ordinal,
      // A run's checkpoint counts turns by run ordinal, as upstream's do.
      appRunOrdinal: run ? run.ordinal : null,
      ref: ref ?? `missing-${ordinal}`,
      status: ref ? "ready" : "missing",
      files,
      capturedAt: now(),
    });
  }

  /** The checkpoint for app run count `turn` (0 is the baseline). */
  checkpointRef(doc: ThreadDoc, turn: number): string | null {
    const checkpoint = (doc.checkpoints ?? []).findLast((c) =>
      c.status !== "stale" && (turn === 0 ? c.appRunOrdinal === null && c.ordinalWithinScope === 0 : c.appRunOrdinal === turn),
    );
    return checkpoint && checkpoint.status === "ready" ? String(checkpoint.ref) : null;
  }

  /** Resolves when every thread's queued runs have finished. */
  async idle(): Promise<void> {
    while (this.draining.size > 0) await Promise.all([...this.draining.values()]);
  }

  async dispatch(command: Command): Promise<{ sequence: number }> {
    const fail = (message: string): never => {
      throw new OrchestrationV2DispatchCommandError({
        commandId: command.commandId as never,
        commandType: command.type,
        message,
      });
    };
    const thread = (): ThreadDoc => {
      const found = this.store.threads.get(String(command.threadId));
      if (!found || found.deletedAt !== null) return fail(`Thread ${String(command.threadId)} not found.`);
      return found;
    };
    const touch = (doc: ThreadDoc) => {
      doc.updatedAt = now();
      return { sequence: this.store.commitThread(doc) };
    };

    if (command.type === "runtime-request.respond") {
      const doc = thread();
      if (command.answers !== undefined && this.userInput) {
        // Files attached to answers move into the thread, as a message's attachments do.
        const attached = Object.fromEntries(
          Object.entries((command.attachmentsByQuestionId ?? {}) as Record<string, Json[]>).map(([questionId, files]) => [
            questionId,
            files.length > 0 && this.claimAttachments ? this.claimAttachments(doc.id, files) : files,
          ]),
        );
        if (this.userInput.respond(doc.id, String(command.requestId), command.answers as Record<string, unknown>, attached)) {
          return { sequence: this.store.sequence };
        }
      }
      const request = (doc.runtimeRequests ?? []).find((r) => r.id === command.requestId);
      const answer = this.approvals.get(String(command.requestId));
      if (!request || request.status !== "pending" || !answer) {
        return fail(`Request ${String(command.requestId)} is no longer waiting for an answer.`);
      }
      answer((command.decision as ApprovalDecision | undefined) ?? "decline");
      return { sequence: this.store.sequence };
    }

    if (ORGANIZATION_COMMANDS.has(String(command.type))) {
      const doc = thread();
      const result = organize(doc, command, now());
      if ("error" in result) return fail(result.error);
      return result.touched ? touch(doc) : { sequence: this.store.commitThread(doc) };
    }

    if (LINK_COMMANDS.has(String(command.type))) {
      const doc = thread();
      const result = applyLinkCommand(doc, command, now());
      if ("error" in result) return fail(result.error);
      if (result.touched) return touch(doc);
      return { sequence: result.changed ? this.store.commitThread(doc) : this.store.sequence };
    }

    switch (command.type) {
      case "thread.create": {
        const id = String(command.threadId);
        if (this.store.threads.has(id)) return fail(`Thread ${id} already exists.`);
        const projectId = String(command.projectId);
        const project = this.store.projects.get(projectId);
        if (!project || project.deletedAt !== null) return fail(`Project ${projectId} not found.`);
        const modelSelection = command.modelSelection as Json;
        const createDenial = this.policy?.runtimeModeDenial(String(command.runtimeMode));
        if (createDenial) return fail(createDenial);
        const at = now();
        const doc: ThreadDoc = {
          id,
          projectId,
          title: String(command.title),
          providerInstanceId: String(modelSelection.instanceId),
          modelSelection,
          runtimeMode: String(command.runtimeMode),
          interactionMode: String(command.interactionMode),
          branch: (command.branch as string | null) ?? null,
          worktreePath: (command.worktreePath as string | null) ?? null,
          ...(command.toolOverrides ? { toolOverrides: command.toolOverrides as Json } : {}),
          ...(command.linkOrigin ? { linkOrigin: command.linkOrigin as Json } : {}),
          createdBy: String(command.createdBy ?? "user"),
          creationSource: String(command.creationSource ?? "web"),
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          deletedAt: null,
          pinnedAt: null,
          lastVisitedAt: at,
          runs: [],
          items: [],
        };
        this.store.threads.set(id, doc);
        const initial = command.initialMessage as Json | undefined;
        if (initial) {
          return this.enqueueMessage(doc, initial);
        }
        return { sequence: this.store.commitThread(doc) };
      }
      case "message.dispatch": {
        const doc = thread();
        if (command.modelSelection) {
          doc.modelSelection = command.modelSelection as Json;
          doc.providerInstanceId = String(doc.modelSelection.instanceId);
        }
        // Steering is not supported by openseek runs yet: a steer queues behind the active run.
        const mode = (command.dispatchMode as Json | undefined)?.type;
        if (mode === "restart_active") {
          const target = doc.runs.find((r) => r.id === (command.dispatchMode as Json).targetRunId);
          if (target) this.controllers.get(target.id)?.abort();
        }
        return this.enqueueMessage(doc, command);
      }
      case "run.interrupt": {
        const doc = thread();
        const run = doc.runs.find((r) => r.id === command.runId);
        if (!run) return fail(`Run ${String(command.runId)} not found.`);
        return this.stopRuns(doc, [run], command.holdQueue === true);
      }
      case "thread.stop":
        return this.stopRuns(thread(), null);
      case "thread.archive": {
        const doc = thread();
        doc.archivedAt = now();
        return touch(doc);
      }
      case "thread.unarchive": {
        const doc = thread();
        doc.archivedAt = null;
        return touch(doc);
      }
      case "thread.delete": {
        const doc = thread();
        if (command.onlyIfUnused === true && (doc.runs.length > 0 || doc.items.length > 0)) {
          return { sequence: this.store.sequence };
        }
        this.abortThread(doc);
        doc.deletedAt = now();
        return touch(doc);
      }
      case "thread.metadata.update": {
        const doc = thread();
        if (command.expectedEmpty === true && (doc.runs.length > 0 || doc.items.length > 0)) {
          return fail("Thread is no longer empty.");
        }
        if (typeof command.title === "string") {
          doc.title = command.title;
          doc.titleRenamed = true;
        }
        if (command.regenerateTitle === true && !this.generateTitle(doc, String(command.commandId), "regenerate")) {
          doc.lastTitleRegeneration = {
            status: "failed",
            message: this.titleGenerator ? "This thread has no messages to title yet." : "Title generation is not set up.",
            requestId: String(command.commandId),
            completedAt: now(),
          };
        }
        if ("branch" in command) doc.branch = (command.branch as string | null) ?? null;
        if ("worktreePath" in command) doc.worktreePath = (command.worktreePath as string | null) ?? null;
        if ("linkedPullRequest" in command) doc.linkedPullRequest = (command.linkedPullRequest as Json | null) ?? null;
        return touch(doc);
      }
      case "provider.switch": {
        const doc = thread();
        if (doc.runs.some((r) => isActiveRunStatus(r.status) && r.status !== "queued")) {
          return fail("Stop the current turn before switching providers.");
        }
        // The next turn goes to the new agent, which gets the conversation as history.
        doc.modelSelection = command.modelSelection as Json;
        doc.providerInstanceId = String(doc.modelSelection.instanceId);
        return touch(doc);
      }
      case "provider-session.detach": {
        const doc = thread();
        if (doc.runs.some((r) => isActiveRunStatus(r.status) && r.status !== "queued")) {
          return fail("Stop the current turn before detaching its session.");
        }
        // The agent's next turn starts a fresh session, handed the conversation as history.
        doc.wire = undefined;
        return { sequence: this.store.commitThread(doc) };
      }
      case "thread.user-input.dismiss": {
        const doc = thread();
        if (this.userInput?.dismiss(doc.id, String(command.requestId))) return { sequence: this.store.sequence };
        const request = (doc.runtimeRequests ?? []).find((r) => r.id === command.requestId);
        const answer = this.approvals.get(String(command.requestId));
        if (!request || request.status !== "pending" || !answer) {
          return fail(`Request ${String(command.requestId)} is no longer waiting for an answer.`);
        }
        answer("cancel");
        return { sequence: this.store.sequence };
      }
      case "thread.model-selection.set": {
        const doc = thread();
        doc.modelSelection = command.modelSelection as Json;
        doc.providerInstanceId = String(doc.modelSelection.instanceId);
        return touch(doc);
      }
      case "thread.runtime-mode.set": {
        const doc = thread();
        const modeDenial = this.policy?.runtimeModeDenial(String(command.runtimeMode));
        if (modeDenial) return fail(modeDenial);
        doc.runtimeMode = String(command.runtimeMode);
        return touch(doc);
      }
      case "thread.tool-overrides.set": {
        const doc = thread();
        doc.toolOverrides = command.toolOverrides as Json;
        return touch(doc);
      }
      case "thread.interaction-mode.set": {
        const doc = thread();
        doc.interactionMode = String(command.interactionMode);
        return touch(doc);
      }
      case "queued-run.cancel": {
        const doc = thread();
        const run = queuedRun(doc, command.runId) ?? fail(`Run ${String(command.runId)} is not queued.`);
        cancelQueued(doc, run, now());
        renumberQueue(doc);
        return touch(doc);
      }
      case "queued-run.edit": {
        const doc = thread();
        const text = String(command.text ?? "");
        if (!text.trim()) return fail(`Queued run ${String(command.runId)} cannot be edited to an empty message.`);
        const run = queuedRun(doc, command.runId) ?? fail(`Run ${String(command.runId)} is not queued.`);
        const item = doc.items.find((i) => i.type === "user_message" && i.messageId === run.userMessageId);
        if (!item) return fail(`Run ${String(command.runId)} has no message to edit.`);
        item.text = text;
        if (Array.isArray(command.attachments)) {
          const kept = new Set(((item.attachments as Json[] | undefined) ?? []).map((a) => String(a.id)));
          const uploaded = (command.attachments as Json[]).filter((a) => !kept.has(String(a.id)));
          const claimed = uploaded.length > 0 && this.claimAttachments ? this.claimAttachments(doc.id, uploaded) : uploaded;
          item.attachments = (command.attachments as Json[]).map((a) =>
            kept.has(String(a.id)) ? a : (claimed[uploaded.indexOf(a)] ?? a),
          );
        }
        if (command.context !== undefined) item.context = command.context as Json;
        if (command.modelSelection) {
          run.modelSelection = command.modelSelection as Json;
          run.providerInstanceId = String(run.modelSelection.instanceId);
        }
        item.updatedAt = now();
        return touch(doc);
      }
      case "queued-run.reorder": {
        const doc = thread();
        const queued = queuedInOrder(doc);
        const moving = queued.find((r) => r.id === command.runId) ?? fail(`Run ${String(command.runId)} is not queued.`);
        const rest = queued.filter((r) => r !== moving);
        const before = command.beforeRunId == null ? rest.length : rest.findIndex((r) => r.id === command.beforeRunId);
        if (before === -1) return fail(`Queue target ${String(command.beforeRunId)} is not queued.`);
        [...rest.slice(0, before), moving, ...rest.slice(before)].forEach((run, index) => {
          run.queuePosition = index + 1;
        });
        renumberQueue(doc);
        return touch(doc);
      }
      case "queued-run.start":
      case "queue.resume": {
        const doc = thread();
        if (doc.archivedAt !== null) return fail(`Thread ${doc.id} is not active.`);
        if (command.type === "queued-run.start") {
          const run = queuedRun(doc, command.runId);
          if (!run || doc.runs.some((r) => isActiveRunStatus(r.status) && r.status !== "queued")) {
            return fail("A queued user message can only be sent now while the thread is stopped.");
          }
          const rest = queuedInOrder(doc).filter((r) => r !== run);
          [run, ...rest].forEach((r, index) => {
            r.queuePosition = index + 1;
          });
          renumberQueue(doc);
        }
        for (const run of doc.runs) if (run.status === "queued") run.queueHeld = false;
        const result = touch(doc);
        this.drain(doc.id);
        return result;
      }
      case "checkpoint.rollback": {
        const doc = thread();
        const result = await rollbackThread(this.store, doc, command, this.checkpointer, now());
        if ("error" in result) return fail(result.error);
        return touch(doc);
      }
      case "thread.fork": {
        const result = forkThread(this.store, command, now());
        if ("error" in result) return fail(result.error);
        this.store.threads.set(result.doc.id, result.doc);
        return { sequence: this.store.commitThread(result.doc) };
      }
      case "thread.merge_back": {
        const result = mergeBack(this.store, command);
        if ("error" in result) return fail(result.error);
        result.target.updatedAt = now();
        return { sequence: this.store.commitThread(result.target) };
      }
      case "queued-message.promote-to-steer":
        return fail("Steering an active run is not available in OpenSeek yet; the message stays queued.");
      case "thread.visit": {
        const doc = thread();
        doc.lastVisitedAt = String(command.visitedAt);
        return { sequence: this.store.commitThread(doc) };
      }
      default:
        return fail(`${command.type} is not available in OpenSeek yet.`);
    }
  }

  // ---- runs

  /** Queues a user message (a dispatch command or a thread's initial message) as a run. */
  private enqueueMessage(doc: ThreadDoc, message: Json): { sequence: number } {
    const messageId = String(message.messageId);
    const text = String(message.text ?? "");
    const uploaded = Array.isArray(message.attachments) ? (message.attachments as Json[]) : [];
    const attachments =
      uploaded.length > 0 && this.claimAttachments ? this.claimAttachments(doc.id, uploaded) : uploaded;
    const at = now();
    // A fork already has its source's conversation: it keeps the title it was given.
    const firstMessage = ![...(doc.inheritedItems ?? []), ...doc.items].some((item) => item.type === "user_message");
    // `/goal` commands change the thread's goal (goals.ts); only setting or resuming one runs the agent.
    const byUser = (message.createdBy ?? "user") === "user";
    const goal = byUser ? applyGoalCommand(doc, { text, attachments: uploaded }) : null;
    const run: RunDoc = {
      id: `run-${messageId}`,
      threadId: doc.id,
      ordinal: doc.runs.length + 1,
      providerInstanceId: doc.providerInstanceId,
      modelSelection: doc.modelSelection,
      userMessageId: messageId,
      status: goal && !goal.run ? "completed" : "queued",
      requestedAt: at,
      startedAt: null,
      completedAt: goal && !goal.run ? at : null,
    };
    doc.runs.push(run);
    doc.items.push({
      ...baseItem(doc, run, messageId, doc.items.length, at),
      type: "user_message",
      messageId,
      text,
      attachments,
      // Inline context (file chips, terminal excerpts) the composer resolves its tokens with.
      // Its records name uploads by their pending ids; point them at the claimed copies.
      ...(message.context === undefined
        ? {}
        : {
            context: remapComposerContextAttachments(
              message.context as never,
              uploaded as never,
              attachments as never,
            ) as unknown as Json,
          }),
      inputIntent: "turn_start",
      createdBy: message.createdBy === "agent" || message.createdBy === "system" ? message.createdBy : "user",
      creationSource: typeof message.creationSource === "string" ? message.creationSource : "web",
      ...(message.delegatedCompletion ? { delegatedCompletion: message.delegatedCompletion as Json } : {}),
      ...(goal?.prompt === undefined ? {} : { goalPrompt: goal.prompt }),
      status: "completed",
      completedAt: at,
    });
    if (firstMessage && (message.createdBy ?? "user") === "user" && doc.titleRenamed !== true) {
      if (typeof message.titleSeed === "string" && message.titleSeed.trim()) doc.title = message.titleSeed.trim();
      this.generateTitle(doc, String(message.commandId ?? `title-${messageId}`), "initial");
    }
    doc.updatedAt = at;
    const sequence = this.store.commitThread(doc);
    this.drain(doc.id);
    return { sequence };
  }

  private drain(threadId: string): void {
    if (this.draining.has(threadId)) return;
    const loop = (async () => {
      for (;;) {
        const doc = this.store.threads.get(threadId);
        if (!doc || doc.deletedAt !== null) return;
        const next = queuedInOrder(doc).find((r) => r.queueHeld !== true);
        if (!next) return;
        await this.execute(doc, next);
      }
    })().finally(() => this.draining.delete(threadId));
    this.draining.set(threadId, loop);
  }

  private async execute(doc: ThreadDoc, run: RunDoc): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    const cwd = doc.worktreePath ?? this.store.projects.get(doc.projectId)?.workspaceRoot;
    const startedAt = now();
    run.status = "running";
    run.startedAt = startedAt;
    this.runObserver?.(doc, run, "started");
    run.queuePosition = null;
    run.queueHeld = false;
    const userItem = doc.items.find((item) => item.messageId === run.userMessageId);
    // Its turn starts now: the message moves after everything that ran while it waited.
    if (userItem) {
      doc.items.splice(doc.items.indexOf(userItem), 1);
      doc.items.push(userItem);
      userItem.startedAt = startedAt;
      doc.items.forEach((item, index) => {
        item.ordinal = index;
      });
    }
    renumberQueue(doc);
    // Queued messages have not happened yet, and rewound runs no longer have.
    const skipped = new Set(
      doc.runs.filter((r) => r.status === "queued" || r.status === "rolled_back").map((r) => r.id),
    );
    const history = [...(doc.inheritedItems ?? []), ...doc.items]
      .filter((item) => item !== userItem && item.runId !== run.id && !skipped.has(String(item.runId)))
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .map((item) => ({
        role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
        text: String(item.text ?? ""),
      }))
      .filter((message) => message.text !== "");
    // The reply streams into one assistant item per stretch of text: a tool call closes the
    // current one, and text after it opens the next, so the timeline interleaves them.
    let textItem: Json | null = null;
    let reasoningItem: Json | null = null;
    let textCount = 0;
    const toolItems = new Map<string, Json>();
    const ownItems: Json[] = [];
    const push = (item: Json) => {
      item.ordinal = doc.items.length;
      doc.items.push(item);
      ownItems.push(item);
    };
    const closeStreaming = (item: Json | null, at: string) => {
      if (!item) return;
      item.streaming = false;
      item.status = "completed";
      item.completedAt = at;
      item.updatedAt = at;
    };
    const openText = () => {
      const id = textCount === 0 ? `${run.id}-assistant` : `${run.id}-assistant-${textCount}`;
      textCount += 1;
      const item: Json = {
        ...baseItem(doc, run, id, doc.items.length, now()),
        type: "assistant_message",
        messageId: id,
        text: "",
        streaming: true,
        status: "running",
        completedAt: null,
      };
      push(item);
      return item;
    };
    textItem = openText();
    doc.updatedAt = startedAt;
    this.store.commitThread(doc);
    // The baseline comes before the first run touches the folder.
    if ((doc.checkpoints ?? []).length === 0) await this.checkpoint(doc, null, cwd);

    // A fork merged back reaches this turn once.
    const handoff = doc.pendingMergeBack;
    if (handoff) {
      delete doc.pendingMergeBack;
      this.store.commitThread(doc);
    }
    let outcome: TurnRunOutcome;
    try {
      // Stopped while the baseline was being taken: the runner never starts.
      const runDenial = this.policy?.runDenial(run.providerInstanceId);
      outcome = controller.signal.aborted ? { status: "cancelled" } : runDenial ? { status: "failed", error: runDenial } : await this.runner.run({
        threadId: doc.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        text: [
          mcpAppContextText(doc.mcpAppContext),
          handoff?.context ?? "",
          typeof userItem?.goalPrompt === "string" ? userItem.goalPrompt : providerText(this.store, userItem),
        ]
          .filter((part) => part !== "")
          .join("\n\n"),
        model: String(run.modelSelection.model ?? "default"),
        history,
        cwd,
        runtimeMode: this.policy ? this.policy.clampRuntimeMode(doc.runtimeMode) : doc.runtimeMode,
        interactionMode: doc.interactionMode,
        signal: controller.signal,
        ...(doc.wire === undefined ? {} : { wire: doc.wire }),
        attachments: (userItem?.attachments as Json[] | undefined) ?? [],
        onWire: (wire) => {
          doc.wire = wire;
        },
        requestApproval: (ask) => this.askApproval(doc, run, ask, controller.signal, push),
        onUsage: (usage) => {
          run.usage = usage;
        },
        onText: (delta) => {
          if (reasoningItem) {
            closeStreaming(reasoningItem, now());
            reasoningItem = null;
            this.store.commitThread(doc);
          }
          if (!textItem) {
            textItem = openText();
            this.store.commitThread(doc);
          }
          const offset = String(textItem.text).length;
          textItem.text = String(textItem.text) + delta;
          this.store.emitTextDelta(doc.id, String(textItem.id), offset, delta);
        },
        onReasoning: (delta) => {
          if (!reasoningItem) {
            // Thinking comes before the reply: an empty reply bubble moves after it.
            if (textItem && String(textItem.text) === "") {
              doc.items.splice(doc.items.indexOf(textItem), 1);
              ownItems.splice(ownItems.indexOf(textItem), 1);
              textItem = null;
            }
            reasoningItem = {
              ...baseItem(doc, run, `${run.id}-reasoning-${ownItems.length}`, doc.items.length, now()),
              type: "reasoning",
              text: "",
              streaming: true,
              status: "running",
              completedAt: null,
            };
            push(reasoningItem);
            this.store.commitThread(doc);
          }
          const offset = String(reasoningItem.text).length;
          reasoningItem.text = String(reasoningItem.text) + delta;
          this.store.emitTextDelta(doc.id, String(reasoningItem.id), offset, delta);
        },
        onToolCall: (call) => {
          const at = now();
          closeStreaming(reasoningItem, at);
          reasoningItem = null;
          if (textItem && String(textItem.text) === "") {
            doc.items.splice(doc.items.indexOf(textItem), 1);
            ownItems.splice(ownItems.indexOf(textItem), 1);
          } else closeStreaming(textItem, at);
          textItem = null;
          const item: Json = {
            ...baseItem(doc, run, `${run.id}-tool-${call.id}`, doc.items.length, at),
            ...startedToolFields(call.name, call.input),
            status: "running",
            completedAt: null,
          };
          toolItems.set(call.id, item);
          push(item);
          this.store.commitThread(doc);
        },
        onToolResult: (result) => {
          const item = toolItems.get(result.id);
          if (!item) return;
          const at = now();
          Object.assign(item, finishedToolFields(item, result.result));
          item.status = result.result.kind === "error" ? "failed" : "completed";
          item.completedAt = at;
          item.updatedAt = at;
          this.store.commitThread(doc);
          this.commandOutput.finish({ threadId: doc.id, itemId: String(item.id) });
          const decorate = this.toolResultDecorator;
          if (decorate && item.type === "dynamic_tool" && item.status === "completed") {
            void decorate(doc.id, item).then((output) => {
              if (!output) return;
              item.output = output;
              item.updatedAt = now();
              this.store.commitThread(doc);
            });
          }
        },
        onToolOutput: ({ id, chunk }) => {
          const item = toolItems.get(id);
          if (item?.type === "command_execution") {
            this.commandOutput.append({ threadId: doc.id, itemId: String(item.id) }, chunk);
          }
        },
      });
    } catch (cause) {
      outcome = { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      this.controllers.delete(run.id);
    }
    if (controller.signal.aborted && outcome.status !== "failed") outcome = { status: "cancelled" };

    const at = now();
    // A run stopped by the user reads as interrupted, as upstream shows it.
    run.status =
      outcome.status === "completed" ? "completed" : outcome.status === "failed" ? "failed" : "interrupted";
    run.completedAt = at;
    if (outcome.status === "failed") run.error = outcome.error;
    const endStatus = run.status === "completed" ? "completed" : run.status;
    for (const item of ownItems) {
      if (item.status !== "running") continue;
      if (item.streaming === true) item.streaming = false;
      item.status = endStatus;
      item.completedAt = at;
      item.updatedAt = at;
    }
    const lastText = textItem as Json | null;
    if (lastText && String(lastText.text) === "" && (outcome.status === "failed" || ownItems.length > 1)) {
      // Nothing streamed into it: drop the empty bubble; a failure shows on the run.
      doc.items.splice(doc.items.indexOf(lastText), 1);
    }
    // The failure shows in the timeline as upstream's error row.
    if (outcome.status === "failed") push(errorItem(doc, run, outcome.error, at));
    doc.items.forEach((item, index) => {
      item.ordinal = index;
    });
    await this.checkpoint(doc, run, cwd);
    doc.updatedAt = at;
    this.store.commitThread(doc);
    for (const item of toolItems.values()) this.commandOutput.finish({ threadId: doc.id, itemId: String(item.id) });
    this.runObserver?.(doc, run, "finished");
    const next = afterGoalRun(doc, run);
    if (doc.goal !== undefined) this.store.commitThread(doc);
    if (next) {
      // The goal is still open: the agent is sent on, as an agent's notice in the timeline.
      this.enqueueMessage(doc, {
        messageId: crypto.randomUUID(),
        text: next.continueWith,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
      });
    }
  }

  /** Records a pending runtime request with its approval card and waits for the user's answer. */
  private askApproval(
    doc: ThreadDoc,
    run: RunDoc,
    ask: ApprovalAsk,
    signal: AbortSignal,
    push: (item: Json) => void,
  ): Promise<ApprovalDecision> {
    if (signal.aborted) return Promise.resolve("cancel");
    const at = now();
    const requestId = `${run.id}-request-${(doc.runtimeRequests ?? []).length + 1}`;
    const request: Json = {
      id: requestId,
      nodeId: `${doc.id}-root`,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: ask.kind,
      status: "pending",
      responseCapability: { type: "live", providerSessionId: run.id },
      createdAt: at,
      resolvedAt: null,
    };
    doc.runtimeRequests = [...(doc.runtimeRequests ?? []), request];
    push({
      ...baseItem(doc, run, `${requestId}-item`, doc.items.length, at),
      type: "approval_request",
      requestId,
      requestKind: ask.kind,
      prompt: ask.prompt,
      ...(ask.reason ? { reason: ask.reason } : {}),
      status: "running",
      completedAt: null,
    });
    run.status = "waiting";
    this.store.commitThread(doc);
    return new Promise<ApprovalDecision>((resolve) => {
      const finish = (decision: ApprovalDecision, status: string) => {
        if (!this.approvals.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const done = now();
        Object.assign(request, { status, resolvedAt: done, decision });
        const item = doc.items.find((i) => i.requestId === requestId && i.type === "approval_request");
        if (item) Object.assign(item, { status: "completed", completedAt: done, updatedAt: done });
        if (run.status === "waiting") run.status = "running";
        this.store.commitThread(doc);
        resolve(decision);
      };
      const onAbort = () => finish("cancel", "cancelled");
      const timer = setTimeout(() => finish("decline", "expired"), this.approvalTimeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.approvals.set(requestId, (decision) => finish(decision, "resolved"));
    });
  }

  /**
   * Stops runs. Stopping the thread (or a run with holdQueue) holds the queue, as upstream
   * does, until the user resumes or sends one now; interrupting a queued run cancels it.
   */
  private stopRuns(doc: ThreadDoc, only: RunDoc[] | null, holdQueue = only === null): { sequence: number } {
    const targets = only ?? doc.runs.filter((r) => isActiveRunStatus(r.status) && r.status !== "queued");
    const at = now();
    for (const run of targets) {
      if (run.status === "queued") cancelQueued(doc, run, at);
      else this.controllers.get(run.id)?.abort();
    }
    if (holdQueue) for (const run of doc.runs) if (run.status === "queued") run.queueHeld = true;
    renumberQueue(doc);
    doc.updatedAt = at;
    return { sequence: this.store.commitThread(doc) };
  }

  private abortThread(doc: ThreadDoc): void {
    for (const run of doc.runs) {
      if (run.status === "queued") run.status = "cancelled";
      this.controllers.get(run.id)?.abort();
    }
  }
}

function queuedRun(doc: ThreadDoc, runId: unknown): RunDoc | undefined {
  return doc.runs.find((r) => r.id === runId && r.status === "queued");
}

/** Queued runs in the order they will be delivered. */
function queuedInOrder(doc: ThreadDoc): RunDoc[] {
  return doc.runs
    .filter((r) => r.status === "queued")
    .sort((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal);
}

/** A cancelled queued message never ran: it leaves the thread with its run marked cancelled. */
function cancelQueued(doc: ThreadDoc, run: RunDoc, at: string): void {
  run.status = "cancelled";
  run.completedAt = at;
  run.queuePosition = null;
  run.queueHeld = false;
  const index = doc.items.findIndex((i) => i.type === "user_message" && i.runId === run.id);
  if (index !== -1) doc.items.splice(index, 1);
  doc.items.forEach((item, position) => {
    item.ordinal = position;
  });
}

/**
 * Settled runs keep their ordinals; queued runs follow them in queue order, so a run that
 * starts always counts after every run that started before it.
 */
function renumberQueue(doc: ThreadDoc): void {
  const queued = queuedInOrder(doc);
  const settled = doc.runs.filter((r) => r.status !== "queued").sort((a, b) => a.ordinal - b.ordinal);
  const after = settled.reduce((max, r) => Math.max(max, r.ordinal), 0);
  queued.forEach((run, index) => {
    run.ordinal = after + index + 1;
    if (run.queuePosition != null) run.queuePosition = index + 1;
  });
  doc.runs.splice(0, doc.runs.length, ...settled, ...queued);
}

/** Upstream's failure classes, guessed from the message the agent or runner gave. */
export function failureClass(message: string): string {
  if (/usage limit|rate.?limit|quota|too many requests|\b429\b/i.test(message)) return "usage_limit";
  if (/auth|sign.?in|log.?in|credential|unauthori[sz]ed|forbidden|\b40[13]\b/i.test(message)) return "permission_error";
  if (/ENOENT|not found on PATH|spawn|ECONNREFUSED|ECONNRESET|unreachable|socket|network|timed? ?out/i.test(message)) return "transport_error";
  return "provider_error";
}

function errorItem(doc: ThreadDoc, run: RunDoc, message: string, at: string): Json {
  const text = message.trim().slice(0, 4096) || "The agent failed.";
  return {
    ...baseItem(doc, run, `${run.id}-error`, doc.items.length, at),
    type: "error",
    status: "failed",
    completedAt: at,
    failure: { class: failureClass(text), message: text, code: null, retryable: null },
  };
}

function baseItem(doc: ThreadDoc, run: RunDoc, id: string, ordinal: number, at: string): Json {
  return {
    id,
    threadId: doc.id,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: at,
    updatedAt: at,
  };
}
