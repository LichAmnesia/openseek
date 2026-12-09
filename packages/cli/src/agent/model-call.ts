// One `model-call` event per model request (AGENT-RUNTIME.md C26). Lets a reader
// see each call's timing and tokens without inferring them from tool events.
// Ids, timestamps and counters only: no prompt, output or error text.
//
// The SDK holds its `finish` chunk until the step's tools are done, so the last
// model output, not `finish`, marks the end of a request that called tools.

import { randomUUID } from "node:crypto";
import type { StreamEvent } from "@openseek/session";
import { classifyError, type ErrorKind } from "./errors.ts";

export type ModelCallPurpose = "step" | "summary";
export type ModelCallStatus = "completed" | "error" | "cancelled";

export interface ModelCallData {
  id: string;
  purpose: ModelCallPurpose;
  model: string;
  startedAt: number;
  firstOutputAt: number | null;
  /** Last model output, or the error; the worker's clock, not server time. */
  endedAt: number;
  status: ModelCallStatus;
  errorKind?: ErrorKind;
  /** Total prompt tokens, cached included. Null means the provider did not report it, never zero. */
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** The `X-Osp-Request-Id` sent, which osp proxy stores as `correlation`. Null when not sent. */
  proxyRequestId: string | null;
}

export interface ModelCallOptions {
  purpose: ModelCallPurpose;
  model: string;
  now: () => number;
  /** Send the request id only to an osp proxy; other servers have no use for it. */
  proxied: boolean;
  emit: (data: ModelCallData) => void;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

export class ModelCall {
  readonly id = `mc_${randomUUID()}`;
  private readonly startedAt: number;
  private firstOutputAt: number | null = null;
  private lastAt: number | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: the SDK's usage shape differs across versions; read structurally.
  private usage: any;
  private cancelled = false;
  private finished = false;

  constructor(private readonly o: ModelCallOptions) {
    this.startedAt = o.now();
  }

  /** Per-request headers to merge into the client's. */
  get headers(): Record<string, string> {
    return this.o.proxied ? { "X-Osp-Request-Id": this.id } : {};
  }

  /** From `RunOptions.onFirstOutput`: the first chunk of any kind, ahead of the first translated event. */
  firstOutput(): void {
    this.firstOutputAt ??= this.o.now();
  }

  observe(ev: StreamEvent): void {
    if (ev.type === "text-delta" || ev.type === "thinking-delta" || ev.type === "tool-call") {
      this.lastAt = this.o.now();
    } else if (ev.type === "finish" || ev.type === "turn-end") {
      if (ev.usage) this.usage = ev.usage;
    } else if (ev.type === "error") {
      this.lastAt = this.o.now();
    } else if (ev.type === "cancelled") {
      this.cancelled = true;
    }
  }

  /** Emits once; later calls do nothing. */
  finish(failure: unknown = null, aborted = false): void {
    if (this.finished) return;
    this.finished = true;
    const cancelled = aborted || this.cancelled;
    const u = this.usage;
    this.o.emit({
      id: this.id,
      purpose: this.o.purpose,
      model: this.o.model,
      startedAt: this.startedAt,
      firstOutputAt: this.firstOutputAt,
      endedAt: this.lastAt ?? this.o.now(),
      status: cancelled ? "cancelled" : failure ? "error" : "completed",
      ...(!cancelled && failure ? { errorKind: classifyError(failure).kind } : {}),
      inputTokens: count(u?.inputTokens),
      outputTokens: count(u?.outputTokens),
      reasoningTokens: count(u?.outputTokenDetails?.reasoningTokens ?? u?.reasoningTokens),
      cacheReadTokens: count(u?.inputTokenDetails?.cacheReadTokens ?? u?.cachedInputTokens),
      cacheWriteTokens: count(u?.inputTokenDetails?.cacheWriteTokens ?? u?.cacheCreationInputTokens),
      proxyRequestId: this.o.proxied ? this.id : null,
    });
  }
}
