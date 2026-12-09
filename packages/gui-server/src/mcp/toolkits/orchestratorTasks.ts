// Delegated tasks (upstream OrchestratorMcpService delegateTask / taskStatus / cancelTask
// @962ed9cb) on OpenSeek's own threads: a task is a child thread launched with
// orchestration.launchThread and read from the store. It finishes when the run that carries the
// task settles; its result is the output the child submitted for that run, or else its last
// assistant message. Tasks are kept in memory: a server restart interrupts every run anyway.
import { execFileSync } from "node:child_process";

import { formatThreadLink } from "@openseek-gui/shared/threadLinks";

import { isActiveRunStatus, type ProjectDoc, type RunDoc, type ThreadDoc } from "../../orch2/store.ts";
import type { UserQuestion } from "../../orch2/userQuestions.ts";
import { McpToolError, type RpcCall } from "../server.ts";

/** What the orchestrator tools need from the environment. */
export interface OrchestratorToolsDeps {
  /** In-process RPC (orchestration.launchThread, orchestration.dispatchCommand, scheduledTasks.*, server.getConfig). */
  readonly rpc: RpcCall;
  /** A thread as the store holds it. */
  readonly thread: (threadId: string) => ThreadDoc | undefined;
  /** Every thread in the store. */
  readonly threads: () => Iterable<ThreadDoc>;
  readonly project: (projectId: string) => ProjectDoc | undefined;
  /** Calls `listener` after each change to a thread (store.onThread); returns the unsubscribe. */
  readonly onThreadChange: (threadId: string, listener: () => void) => () => void;
  /** This environment's id, for thread links. Default "openseek-local". */
  readonly environmentId?: string;
  /** Runs git in `cwd` and returns its trimmed stdout; throws on failure. Default: the git CLI. */
  readonly git?: (cwd: string, args: ReadonlyArray<string>) => string;
  /** Shows a launched child as the parent's subagent (orch2/subagents.ts); returns the unwatch. */
  readonly linkSubagent?: (link: {
    parentThreadId: string;
    childThreadId: string;
    taskId: string;
    prompt: string;
    title: string;
    modelSelection: Record<string, unknown>;
  }) => () => void;
  /** Private secret cards (orch2/secretRequests.ts); without it, request_secret is refused. */
  readonly secrets?: {
    ask(threadId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  };
  /** Question cards (orch2/userQuestions.ts); without it, ask_user_question is refused. */
  readonly questions?: {
    ask(threadId: string, questions: ReadonlyArray<UserQuestion>): Promise<Record<string, unknown>>;
  };
}

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;

// Set only on results for still-running tasks whose completion will wake the parent.
export const RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";

type TaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

const TERMINAL = new Set<TaskStatus>(["completed", "failed", "cancelled", "interrupted"]);
export const isTerminalTaskStatus = (status: string) => TERMINAL.has(status as TaskStatus);
const APPROVAL_KINDS = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);

export function taskStatusForRun(run: Pick<RunDoc, "status"> | undefined): TaskStatus {
  switch (run?.status) {
    case "queued":
      return "queued";
    case "preparing":
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "running";
  }
}

export const defaultGit = (cwd: string, args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface DelegatedTask {
  readonly taskId: string;
  readonly parentThreadId: string;
  readonly childThreadId: string;
  readonly childRunId: string | null;
  readonly title: string;
  readonly modelSelection: { instanceId: string; model: string; options?: ReadonlyArray<unknown> };
  /** The caller read the finished result, so its completion need not wake it. */
  delivered: boolean;
  /** Whether the parent is told when the task finishes (async tasks, and waits that gave up). */
  wakeParent: boolean;
  cancelled: boolean;
  unwatch: (() => void) | null;
}

export type CallerThread = ThreadDoc;

/** The caller's thread, which must still exist. */
export function callerThread(deps: OrchestratorToolsDeps, threadId: string): CallerThread {
  const thread = deps.thread(threadId);
  if (!thread || thread.deletedAt !== null) throw new McpToolError(`Thread ${threadId} was not found.`);
  return thread;
}

/** The run the caller is in now: started and not settled. */
export const activeRun = (thread: ThreadDoc) =>
  thread.runs.findLast((run) => run.status !== "queued" && isActiveRunStatus(run.status));

export class DelegatedTasks {
  private readonly tasks = new Map<string, DelegatedTask>();
  /** Retries of one clientRequestId by one thread return the task it made. */
  private readonly byRequest = new Map<string, string>();
  /** JSON results agents submitted with openseek_submit_output, by run id. */
  private readonly outputs = new Map<string, string>();

  constructor(private readonly deps: OrchestratorToolsDeps) {}

  link(threadId: string, title?: string): string {
    return formatThreadLink(
      { environmentId: (this.deps.environmentId ?? "openseek-local") as never, threadId: threadId as never },
      title,
    );
  }

  requestTask(parentThreadId: string, clientRequestId: string | undefined): string | undefined {
    return clientRequestId === undefined ? undefined : this.byRequest.get(`${parentThreadId}\u0000${clientRequestId}`);
  }

  submitOutput(runId: string, json: string): void {
    this.outputs.set(runId, json);
  }

  submittedOutput(runId: string): string | undefined {
    return this.outputs.get(runId);
  }

  register(input: {
    readonly parentThreadId: string;
    readonly childThreadId: string;
    readonly messageId: string;
    readonly title: string;
    readonly modelSelection: DelegatedTask["modelSelection"];
    readonly clientRequestId: string | undefined;
    readonly wakeParent: boolean;
  }): string {
    const child = this.deps.thread(input.childThreadId);
    const run = child?.runs.find((candidate) => candidate.userMessageId === input.messageId) ?? child?.runs[0];
    const taskId = `task-${crypto.randomUUID()}`;
    const task: DelegatedTask = {
      taskId,
      parentThreadId: input.parentThreadId,
      childThreadId: input.childThreadId,
      childRunId: run?.id ?? null,
      title: input.title,
      modelSelection: input.modelSelection,
      delivered: false,
      wakeParent: input.wakeParent,
      cancelled: false,
      unwatch: null,
    };
    this.tasks.set(taskId, task);
    if (input.clientRequestId !== undefined) {
      this.byRequest.set(`${input.parentThreadId}\u0000${input.clientRequestId}`, taskId);
    }
    task.unwatch = this.deps.onThreadChange(input.childThreadId, () => this.settleCheck(task));
    this.settleCheck(task);
    return taskId;
  }

  /** The task, which only its parent thread may see. */
  find(parentThreadId: string, taskId: string): DelegatedTask {
    const task = this.tasks.get(taskId);
    if (task === undefined || task.parentThreadId !== parentThreadId) {
      throw new McpToolError(`Delegated task ${taskId} was not found. Only the thread that delegated a task can read it.`);
    }
    return task;
  }

  private taskRun(task: DelegatedTask): RunDoc | undefined {
    const child = this.deps.thread(task.childThreadId);
    return child?.runs.find((run) => run.id === task.childRunId);
  }

  private status(task: DelegatedTask): TaskStatus {
    const child = this.deps.thread(task.childThreadId);
    if (!child || child.deletedAt !== null) return "cancelled";
    return taskStatusForRun(this.taskRun(task));
  }

  /** The run's result: what it submitted, else its last assistant message, else its error. */
  private runSummary(thread: ThreadDoc, run: RunDoc): string | null {
    const submitted = this.outputs.get(run.id);
    if (submitted !== undefined) return submitted;
    const message = thread.items.findLast(
      (item) => item.type === "assistant_message" && item.runId === run.id && String(item.text ?? "").trim() !== "",
    );
    if (message) return String(message.text);
    return run.status === "failed" ? (run.error ?? null) : null;
  }

  /** The task as `delegate_task` and `task_status` return it. Reading a finished one delivers it. */
  read(task: DelegatedTask, options: { waitTimedOut?: boolean; acknowledge?: boolean } = {}): Record<string, unknown> {
    const child = this.deps.thread(task.childThreadId);
    const run = this.taskRun(task);
    const status = this.status(task);
    const terminal = isTerminalTaskStatus(status);
    const runs = child?.runs ?? [];
    const later = runs.filter(
      (candidate) =>
        run !== undefined &&
        candidate.ordinal > run.ordinal &&
        isActiveRunStatus(candidate.status) &&
        !(candidate.status === "queued" && candidate.queueHeld === true),
    );
    const latestTerminal = runs.filter((candidate) => isTerminalTaskStatus(taskStatusForRun(candidate))).at(-1);
    const runIds = new Set(runs.filter((candidate) => run === undefined || candidate.ordinal >= run.ordinal).map((r) => r.id));
    const pending = (child?.runtimeRequests ?? []).filter(
      (request) => request.status === "pending" && runIds.has(String(request.runId)),
    );
    const approval = pending.find((request) => APPROVAL_KINDS.has(String(request.kind)));
    const summary = terminal && child && run ? this.runSummary(child, run) : null;
    if (terminal && options.acknowledge) task.delivered = true;
    return {
      taskId: task.taskId,
      childThreadId: task.childThreadId,
      link: this.link(task.childThreadId, child?.title ?? task.title),
      childRunId: task.childRunId,
      childNodeId: task.taskId,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: later.length > 0,
      latestTerminalRunId: latestTerminal?.id ?? null,
      latestTerminalStatus: latestTerminal ? taskStatusForRun(latestTerminal) : null,
      latestTerminalSummary: latestTerminal && child ? this.runSummary(child, latestTerminal) : null,
      latestTerminalResultContextTransferId: null,
      providerInstanceId: task.modelSelection.instanceId,
      model: task.modelSelection.model,
      ...(task.modelSelection.options === undefined ? {} : { options: task.modelSelection.options }),
      summary,
      resultContextTransferId: null,
      hasPendingQuestion: pending.some((request) => !APPROVAL_KINDS.has(String(request.kind))),
      pendingApproval: approval
        ? { requestId: String(approval.id), kind: String(approval.kind), runId: String(approval.runId) }
        : null,
      waitTimedOut: options.waitTimedOut === true,
      ...(terminal ? {} : { next: RUNNING_TASK_NEXT }),
    };
  }

  private endsWait(task: DelegatedTask): boolean {
    const result = this.read(task);
    return result.hasPendingQuestion === true || result.pendingApproval !== null || isTerminalTaskStatus(String(result.status));
  }

  /**
   * Waits up to `timeoutMs` (at most 45 s) for the task to finish or ask something. A wait that
   * gives up leaves the task running, and its completion wakes the parent.
   */
  async wait(task: DelegatedTask, timeoutMs: number | undefined): Promise<Record<string, unknown>> {
    const limit = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
    const ended = await new Promise<boolean>((resolve) => {
      if (this.endsWait(task)) return resolve(true);
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, limit);
      off = this.deps.onThreadChange(task.childThreadId, () => {
        if (!this.endsWait(task)) return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
    });
    const result = this.read(task, { waitTimedOut: !ended, acknowledge: true });
    if (!isTerminalTaskStatus(String(result.status))) task.wakeParent = true;
    return result;
  }

  /** Stops the child's runs and drops its queued ones; a finished task keeps its result. */
  async cancel(task: DelegatedTask, reason: string | undefined): Promise<string> {
    const before = this.status(task);
    task.cancelled = true;
    task.wakeParent = false;
    const child = this.deps.thread(task.childThreadId);
    if (!child || child.deletedAt !== null) return before;
    const dispatch = (command: Record<string, unknown>) =>
      this.deps.rpc("orchestration.dispatchCommand", { commandId: crypto.randomUUID(), threadId: child.id, ...command });
    const live = child.runs.some((run) => isActiveRunStatus(run.status));
    if (!live && !isTerminalTaskStatus(before)) {
      throw new McpToolError(`Delegated task ${task.taskId} has no interruptible child run.`);
    }
    try {
      for (const run of child.runs.filter((candidate) => candidate.status === "queued")) {
        await dispatch({ type: "queued-run.cancel", runId: run.id });
      }
      if (child.runs.some((run) => isActiveRunStatus(run.status))) {
        await dispatch({
          type: "thread.stop",
          reason: reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`,
        });
      }
    } catch (error) {
      throw new McpToolError(`Unable to stop delegated task ${task.taskId}: ${errorText(error)}`);
    }
    return isTerminalTaskStatus(before) ? before : "cancel_requested";
  }

  /** When the task's run settles, tells the parent once unless its result was already read. */
  private settleCheck(task: DelegatedTask): void {
    if (!isTerminalTaskStatus(this.status(task))) return;
    task.unwatch?.();
    task.unwatch = null;
    // The store emits synchronously inside a commit: wake the parent after it.
    queueMicrotask(() => {
      if (task.delivered || !task.wakeParent || task.cancelled) return;
      const parent = this.deps.thread(task.parentThreadId);
      if (!parent || parent.deletedAt !== null) return;
      task.wakeParent = false;
      void this.deps
        .rpc("orchestration.dispatchCommand", {
          type: "message.dispatch",
          commandId: crypto.randomUUID(),
          threadId: parent.id,
          messageId: crypto.randomUUID(),
          text: `Delegated task ${task.taskId} reached a terminal state. Use task_status with taskId ${task.taskId} to read the result.`,
          attachments: [],
          // Upstream's delegated-completion wake: an agent's notice, folded in the timeline.
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: parent.runs.at(-1)?.id ?? parent.id,
            generation: 1,
            taskIds: [task.taskId],
          },
        })
        .catch(() => {});
    });
  }

  /** Stops watching every task (server shutdown, tests). */
  close(): void {
    for (const task of this.tasks.values()) {
      task.unwatch?.();
      task.unwatch = null;
    }
  }
}
