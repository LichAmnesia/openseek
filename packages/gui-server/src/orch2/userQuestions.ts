// Question cards for agents: `ask_user_question` puts the upstream `user_input_request` card in
// the caller's running turn (a pending `user_input` runtime request) and waits for the answer
// that `runtime-request.respond` carries, as upstream's provider question tools do (Claude's
// AskUserQuestion, Codex's request_user_input). Dismissing the card, stopping the run or no
// answer in time ends the wait without answers.
import { randomBytes } from "node:crypto";

import { type Json, type OrchStore, type RunDoc, type ThreadDoc, isActiveRunStatus } from "./store.ts";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

export interface UserQuestionOption {
  readonly label: string;
  readonly description: string;
}

export interface UserQuestion {
  readonly id?: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<UserQuestionOption>;
  readonly multiSelect?: boolean;
}

/** A file the user attached to an answer, where the agent can read it. */
export interface AnswerFile {
  readonly name: string;
  readonly mimeType: string;
  readonly path: string | null;
}

export type UserQuestionsResult =
  | {
      readonly status: "answered";
      readonly answers: Record<string, unknown>;
      readonly attachments?: Record<string, AnswerFile[]>;
    }
  | { readonly status: "dismissed" | "cancelled" | "timed_out"; readonly note: string };

const UNANSWERED_NOTE = {
  dismissed: "The user dismissed the questions. Don't ask again; go on with your best judgment or ask in your reply.",
  cancelled: "The card closed with the run.",
  timed_out: "No answer in time. Go on with your best judgment and say what you assumed.",
} as const;

interface Pending {
  readonly threadId: string;
  readonly finish: (result: UserQuestionsResult, attachments?: Record<string, Json[]>) => void;
}

export interface UserQuestionsOptions {
  readonly store: OrchStore;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** The stored file behind a chat attachment id. */
  readonly attachmentPath?: (attachmentId: string) => string | null;
}

export class UserQuestions {
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;

  constructor(private readonly options: UserQuestionsOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Shows the card in the caller's running turn and waits for the user's answers. */
  ask(threadId: string, questions: ReadonlyArray<UserQuestion>, signal?: AbortSignal): Promise<UserQuestionsResult> {
    const doc = this.options.store.threads.get(threadId);
    const run = doc ? activeRun(doc) : undefined;
    if (!doc || !run) return Promise.reject(new Error("This thread has no running turn to ask in."));
    if (questions.length === 0) return Promise.reject(new Error("Ask at least one question."));
    const at = new Date(this.now()).toISOString();
    const requestId = `${run.id}-question-${randomBytes(6).toString("hex")}`;
    const shown = questions.map((question, index) => ({
      id: question.id?.trim() || `q${index + 1}`,
      header: question.header,
      question: question.question,
      options: question.options.map((option) => ({ label: option.label, description: option.description })),
      multiSelect: question.multiSelect ?? false,
    }));
    if (new Set(shown.map((question) => question.id)).size !== shown.length) {
      return Promise.reject(new Error("Each question needs its own `id`."));
    }
    const request: Json = {
      id: requestId,
      nodeId: `${doc.id}-root`,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: run.id },
      createdAt: at,
      resolvedAt: null,
    };
    const item: Json = {
      id: `${requestId}-item`,
      threadId: doc.id,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: doc.items.length,
      title: null,
      startedAt: at,
      updatedAt: at,
      type: "user_input_request",
      requestId,
      questions: shown,
      status: "running",
      completedAt: null,
    };
    doc.runtimeRequests = [...(doc.runtimeRequests ?? []), request];
    doc.items = [...doc.items, item];
    const resumeStatus = run.status;
    run.status = "waiting";
    doc.updatedAt = at;
    this.options.store.commitThread(doc);
    return new Promise<UserQuestionsResult>((resolve) => {
      let done = false;
      const finish = (result: UserQuestionsResult, attachments: Record<string, Json[]> = {}) => {
        if (done) return;
        done = true;
        this.pending.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unsubscribe();
        const current = this.options.store.threads.get(threadId);
        if (current) {
          const ended = new Date(this.now()).toISOString();
          const status =
            result.status === "answered" ? "resolved" : result.status === "timed_out" ? "expired" : "cancelled";
          const live = (current.runtimeRequests ?? []).find((candidate) => candidate.id === requestId);
          if (live) {
            Object.assign(live, { status, resolvedAt: ended, ...(result.status === "answered" ? { answers: result.answers } : {}) });
          }
          const card = current.items.find((candidate) => candidate.id === item.id);
          if (card) {
            Object.assign(card, { status: "completed", completedAt: ended, updatedAt: ended });
            if (result.status === "answered") {
              card.questionAnswer = {
                requestId,
                questionTextById: Object.fromEntries(shown.map((question) => [question.id, question.question])),
                answers: result.answers,
                attachmentsByQuestionId: attachments,
              };
            }
          }
          const liveRun = current.runs.find((candidate) => candidate.id === run.id);
          if (liveRun?.status === "waiting") liveRun.status = resumeStatus === "waiting" ? "running" : resumeStatus;
          current.updatedAt = ended;
          this.options.store.commitThread(current);
        }
        resolve(result);
      };
      const unanswered = (status: "dismissed" | "cancelled" | "timed_out"): UserQuestionsResult => ({
        status,
        note: UNANSWERED_NOTE[status],
      });
      const onAbort = () => finish(unanswered("cancelled"));
      const timer = setTimeout(() => finish(unanswered("timed_out")), this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      // The run ending (stop, failure) closes the card too.
      const unsubscribe = this.options.store.onThread(threadId, () => {
        const live = this.options.store.threads.get(threadId)?.runs.find((candidate) => candidate.id === run.id);
        if (!live || !isActiveRunStatus(live.status)) queueMicrotask(() => finish(unanswered("cancelled")));
      });
      this.pending.set(requestId, { threadId, finish });
    });
  }

  /** `runtime-request.respond` with answers; false when the request is not one of these cards. */
  respond(
    threadId: string,
    requestId: string,
    answers: Record<string, unknown> | undefined,
    attachmentsByQuestionId: Record<string, Json[]> = {},
  ): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || pending.threadId !== threadId) return false;
    if (answers === undefined) {
      pending.finish({ status: "dismissed", note: UNANSWERED_NOTE.dismissed });
      return true;
    }
    const files = Object.fromEntries(
      Object.entries(attachmentsByQuestionId)
        .filter(([, list]) => list.length > 0)
        .map(([questionId, list]) => [
          questionId,
          list.map((file) => ({
            name: String(file.name),
            mimeType: String(file.mimeType),
            path: this.options.attachmentPath?.(String(file.id)) ?? null,
          })),
        ]),
    );
    pending.finish(
      { status: "answered", answers, ...(Object.keys(files).length > 0 ? { attachments: files } : {}) },
      attachmentsByQuestionId,
    );
    return true;
  }

  /** `thread.user-input.dismiss`; false when the request is not one of these cards. */
  dismiss(threadId: string, requestId: string): boolean {
    return this.respond(threadId, requestId, undefined);
  }
}

function activeRun(thread: ThreadDoc): RunDoc | undefined {
  return thread.runs.findLast((run) => run.status !== "queued" && isActiveRunStatus(run.status));
}
