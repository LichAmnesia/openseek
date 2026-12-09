// Adapted from pingdotgg/t3code apps/server/src/secrets/SecretRequests.ts@962ed9cb (MIT). See NOTICE.
//
// An agent's `request_secret` puts a private card in its thread (a `secret_request` turn item).
// The user's answer (`secrets.answerRequest`) never enters the thread: the value is kept here
// under a one-use `secret-ref:` the agent passes to a tool, or written to an owner-only file
// its shell commands read. The thread records only the card's status.
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Json, type OrchStore, type RunDoc, type ThreadDoc, isActiveRunStatus } from "./store.ts";

const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;

/** What the agent reads when its card ends without a secret (upstream SECRET_REQUEST_UNSAVED_NOTE). */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined: "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled: "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out: "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

export type SecretRequestFailureReason =
  | "not_found"
  | "already_answered"
  | "fields_mismatch"
  | "agent_stopped"
  | "store_failed"
  | "reference_unreadable"
  | "invalid_ref"
  | "ref_unavailable"
  | "ref_expired";

const FAILURE_MESSAGES: Record<SecretRequestFailureReason, string> = {
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Update the app and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "OpenSeek has no secret provider configured, so a reference cannot be read. Paste the value instead.",
  invalid_ref: "That secretRef is not valid.",
  ref_unavailable: "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
};

/** The wire `SecretRequestError`: a tagged error the client maps by `reason`. */
export class SecretRequestError extends Error {
  readonly _tag = "SecretRequestError";
  constructor(readonly reason: SecretRequestFailureReason) {
    super(FAILURE_MESSAGES[reason]);
  }
}

export interface SecretRequestField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
}

export interface SecretAskInput {
  readonly label: string;
  readonly reason: string;
  readonly url?: string;
  readonly placeholder?: string;
  readonly delivery?: "secretRef" | "file";
  readonly fields?: ReadonlyArray<SecretRequestField>;
  readonly value?: string;
  readonly timeoutMs?: number;
  readonly clientRequestId?: string;
}

export type SecretAskResult =
  | { readonly status: "saved"; readonly secretRef: string }
  | { readonly status: "saved"; readonly file: string }
  | { readonly status: "saved"; readonly files: Record<string, string> }
  | { readonly status: "declined" | "cancelled" | "timed_out"; readonly note: string };

export type SecretAnswer =
  | { readonly type: "save"; readonly secret: string }
  | { readonly type: "save"; readonly values: Record<string, string> }
  | { readonly type: "decline" }
  | { readonly type: "reference"; readonly reference: unknown };

interface Pending {
  readonly threadId: string;
  readonly item: Json;
  readonly fields: ReadonlyArray<SecretRequestField> | undefined;
  readonly delivery: "secretRef" | "file";
  readonly resolve: (result: SecretAskResult) => void;
}

interface StoredValue {
  readonly projectId: string | null;
  readonly value: string;
  readonly savedAt: number;
}

export interface SecretRequestsOptions {
  readonly store: OrchStore;
  /** Owner-only directory for `file` deliveries. */
  readonly filesDir: string;
  readonly now?: () => number;
}

export class SecretRequests {
  private readonly pending = new Map<string, Pending>();
  /** One-use values by ref. Kept in memory only: a restart forgets them, as a run would end. */
  private readonly values = new Map<string, StoredValue>();
  /** Retries of one clientRequestId by one thread wait on the same card. */
  private readonly byRequest = new Map<string, Promise<SecretAskResult>>();
  private readonly salt = randomBytes(32);
  private readonly now: () => number;

  constructor(private readonly options: SecretRequestsOptions) {
    this.now = options.now ?? Date.now;
  }

  private refFor(threadId: string, itemId: string, field?: string): string {
    const mac = createHmac("sha256", this.salt).update(`${threadId}\n${itemId}\n${field ?? ""}`).digest("hex");
    return `secret-ref:${mac.slice(0, 32)}`;
  }

  /** Shows the card in the caller's running turn and waits for the user's answer. */
  ask(threadId: string, input: SecretAskInput, signal?: AbortSignal): Promise<SecretAskResult> {
    if (input.value !== undefined) return Promise.resolve(this.savePasted(threadId, input.value));
    const key = input.clientRequestId === undefined ? undefined : `${threadId}\n${input.clientRequestId}`;
    const existing = key === undefined ? undefined : this.byRequest.get(key);
    if (existing) return existing;
    const promise = this.openCard(threadId, input, signal);
    if (key !== undefined) {
      this.byRequest.set(key, promise);
      void promise.finally(() => setTimeout(() => this.byRequest.delete(key), 60_000).unref?.());
    }
    return promise;
  }

  private openCard(threadId: string, input: SecretAskInput, signal?: AbortSignal): Promise<SecretAskResult> {
    const doc = this.options.store.threads.get(threadId);
    const run = doc ? activeRun(doc) : undefined;
    if (!doc || !run) throw new SecretRequestError("agent_stopped");
    const at = new Date(this.now()).toISOString();
    const itemId = `${run.id}-secret-${randomBytes(6).toString("hex")}`;
    const delivery = input.delivery ?? (input.fields !== undefined ? "file" : "secretRef");
    const item: Json = {
      id: itemId,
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
      type: "secret_request",
      label: input.label,
      reason: input.reason,
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.placeholder !== undefined ? { placeholder: input.placeholder } : {}),
      ...(delivery === "file" ? { delivery: "file" } : {}),
      ...(input.fields !== undefined ? { fields: input.fields } : {}),
      secretStatus: "pending",
      status: "running",
      completedAt: null,
    };
    doc.items = [...doc.items, item];
    doc.updatedAt = at;
    this.options.store.commitThread(doc);
    return new Promise<SecretAskResult>((resolve) => {
      let done = false;
      const finish = (result: SecretAskResult, status: "saved" | "declined" | "cancelled") => {
        if (done) return;
        done = true;
        this.pending.delete(itemId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.setStatus(threadId, itemId, status);
        resolve(result);
      };
      const unsaved = (status: "declined" | "cancelled" | "timed_out"): SecretAskResult => ({
        status,
        note: SECRET_REQUEST_UNSAVED_NOTE[status],
      });
      const onAbort = () => finish(unsaved("cancelled"), "cancelled");
      const timer = setTimeout(() => finish(unsaved("timed_out"), "cancelled"), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      // The run ending (stop, failure, settle) closes the card too.
      const unsubscribe = this.options.store.onThread(threadId, () => {
        const current = this.options.store.threads.get(threadId);
        const live = current?.runs.find((r) => r.id === run.id);
        if (!live || !isActiveRunStatus(live.status)) {
          unsubscribe();
          finish(unsaved("cancelled"), "cancelled");
        }
      });
      this.pending.set(itemId, {
        threadId,
        item,
        fields: input.fields,
        delivery,
        resolve: (result) => {
          unsubscribe();
          finish(result, result.status === "saved" ? "saved" : "declined");
        },
      });
    });
  }

  private setStatus(threadId: string, itemId: string, secretStatus: "saved" | "declined" | "cancelled") {
    const doc = this.options.store.threads.get(threadId);
    const item = doc?.items.find((candidate) => candidate.id === itemId);
    if (!doc || !item) return;
    const at = new Date(this.now()).toISOString();
    Object.assign(item, { secretStatus, status: "completed", completedAt: at, updatedAt: at });
    doc.updatedAt = at;
    this.options.store.commitThread(doc);
  }

  /** `secrets.answerRequest`: the user's answer to a card. */
  answer(input: { readonly threadId: string; readonly turnItemId: string; readonly answer: SecretAnswer }): void {
    const pending = this.pending.get(input.turnItemId);
    if (!pending || pending.threadId !== input.threadId) {
      const doc = this.options.store.threads.get(input.threadId);
      const item = doc?.items.find((candidate) => candidate.id === input.turnItemId);
      if (item?.type === "secret_request" && item.secretStatus !== "pending") throw new SecretRequestError("already_answered");
      if (item?.type === "secret_request") throw new SecretRequestError("agent_stopped");
      throw new SecretRequestError("not_found");
    }
    const { answer } = input;
    if (answer.type === "decline") {
      pending.resolve({ status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined });
      return;
    }
    if (answer.type === "reference") throw new SecretRequestError("reference_unreadable");
    const entries = answerValues(pending.fields, answer);
    if (entries === undefined) throw new SecretRequestError("fields_mismatch");
    const projectId = this.options.store.threads.get(pending.threadId)?.projectId ?? null;
    if (pending.delivery === "file") {
      const files: Record<string, string> = {};
      for (const [name, value] of entries) files[name ?? ""] = this.writeFile(value);
      pending.resolve(
        pending.fields === undefined ? { status: "saved", file: files[""]! } : { status: "saved", files },
      );
      return;
    }
    const [first] = entries;
    if (first === undefined || entries.length !== 1) throw new SecretRequestError("fields_mismatch");
    const ref = this.refFor(pending.threadId, input.turnItemId);
    this.values.set(ref, { projectId, value: first[1], savedAt: this.now() });
    pending.resolve({ status: "saved", secretRef: ref });
  }

  /** The value behind a one-use ref; the ref is spent. */
  consume(ref: string): string {
    if (!REF_PATTERN.test(ref)) throw new SecretRequestError("invalid_ref");
    const stored = this.values.get(ref);
    if (!stored) throw new SecretRequestError("ref_unavailable");
    this.values.delete(ref);
    if (this.now() - stored.savedAt > SECRET_REF_TTL_MS) throw new SecretRequestError("ref_expired");
    return stored.value;
  }

  /** A secret the user pasted in chat goes straight to an owner-only file, with no card. */
  private savePasted(threadId: string, value: string): SecretAskResult {
    if (!this.options.store.threads.get(threadId)) throw new SecretRequestError("agent_stopped");
    return { status: "saved", file: this.writeFile(value) };
  }

  private writeFile(value: string): string {
    const dir = this.options.filesDir;
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      this.sweep();
      const file = join(dir, randomBytes(16).toString("hex"));
      writeFileSync(file, value, { mode: 0o600 });
      return file;
    } catch {
      throw new SecretRequestError("store_failed");
    }
  }

  /** Files older than a day go. */
  private sweep(): void {
    const dir = this.options.filesDir;
    for (const name of readdirSync(dir)) {
      if (!/^[0-9a-f]{32}$/.test(name)) continue;
      const file = join(dir, name);
      try {
        if (this.now() - statSync(file).mtimeMs > SECRET_REF_TTL_MS) unlinkSync(file);
      } catch {
        // Gone already.
      }
    }
  }
}

function activeRun(thread: ThreadDoc): RunDoc | undefined {
  return thread.runs.findLast((run) => run.status !== "queued" && isActiveRunStatus(run.status));
}

/** The answer's value per field, or undefined when it does not answer exactly those fields. */
function answerValues(
  fields: ReadonlyArray<SecretRequestField> | undefined,
  answer: Exclude<SecretAnswer, { readonly type: "decline" } | { readonly type: "reference" }>,
): ReadonlyArray<readonly [string | undefined, string]> | undefined {
  if (fields === undefined) return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  if (Object.keys(values).length !== fields.length) return undefined;
  const entries: Array<readonly [string, string]> = [];
  for (const field of fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value === undefined) return undefined;
    entries.push([field.name, value]);
  }
  return entries;
}
