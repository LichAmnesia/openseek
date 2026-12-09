// Model and tool spans for the osp Agents page (AGENT-RUNTIME.md C26). Ids,
// durations and counters only. Reporting never blocks the worker: a failed report
// is dropped, and `flush` waits at most one request timeout at the end of a run.

import type { ModelCallData } from "./model-call.ts";
import type { OspTarget } from "./osp.ts";
import { executionId } from "./osp.ts";

const ID_RE = /[^A-Za-z0-9_.:-]/g;
const TIMEOUT_MS = 2000;
/** The proxy accepts 64; a real step calls far fewer tools. */
const MAX_DEPENDENCIES = 32;

function clean(value: string, max: number): string {
  return value.replace(ID_RE, "-").slice(0, max);
}

const STATUS = { completed: "completed", error: "failed", cancelled: "cancelled" } as const;

interface OpenTool {
  spanId: string;
  name: string;
  startedAt: number;
  callId: string;
}

export class OspSpans {
  private readonly pending = new Set<Promise<void>>();
  private readonly open = new Map<string, OpenTool>();
  /** Tools of the request in progress, in call order. */
  private called: string[] = [];
  /** What the next request follows. */
  private previous: string[] = [];

  constructor(
    private readonly target: OspTarget | null,
    private readonly runId: string,
    private readonly now: () => number,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private spanId(id: string): string {
    return `${clean(this.runId, 60)}:${clean(id, 60)}`;
  }

  toolStart(id: string, name: string, callId: string): void {
    if (!this.target) return;
    const spanId = this.spanId(id);
    this.open.set(id, { spanId, name: clean(name, 64) || "tool", startedAt: this.now(), callId: this.spanId(callId) });
    this.called.push(spanId);
  }

  toolEnd(id: string, failed: boolean): void {
    const tool = this.open.get(id);
    if (!tool) return;
    this.open.delete(id);
    this.sendTool(tool, failed ? "failed" : "completed");
  }

  modelCall(d: ModelCallData): void {
    if (!this.target) return;
    const spanId = this.spanId(d.id);
    const usage = {
      input_tokens: d.inputTokens,
      output_tokens: d.outputTokens,
      reasoning_tokens: d.reasoningTokens,
      cache_read_tokens: d.cacheReadTokens,
      cache_write_tokens: d.cacheWriteTokens,
    };
    this.send(
      {
        span_id: spanId,
        kind: "model",
        name: d.purpose === "summary" ? "compaction" : "model-call",
        status: STATUS[d.status],
        duration_ms: Math.max(0, d.endedAt - d.startedAt),
        ended_ago_ms: Math.max(0, this.now() - d.endedAt),
        model: d.model,
        ...(d.firstOutputAt !== null ? { ttft_ms: Math.max(0, d.firstOutputAt - d.startedAt) } : {}),
        ...Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== null)),
        ...(d.proxyRequestId ? { correlation: d.proxyRequestId } : {}),
        depends_on: this.previous.slice(0, MAX_DEPENDENCIES),
      },
    );
    this.previous = this.called.length > 0 ? this.called : [spanId];
    this.called = [];
  }

  /** Reports tools still open, then waits for what is in flight. */
  async flush(): Promise<void> {
    for (const tool of this.open.values()) this.sendTool(tool, "interrupted");
    this.open.clear();
    await Promise.allSettled([...this.pending]);
  }

  private sendTool(tool: OpenTool, status: "completed" | "failed" | "interrupted"): void {
    this.send({
      span_id: tool.spanId,
      kind: "tool",
      name: tool.name,
      status,
      duration_ms: Math.max(0, this.now() - tool.startedAt),
      depends_on: [tool.callId],
      ...(status === "interrupted" ? { incomplete: true } : {}),
    });
  }

  private send(span: Record<string, unknown>): void {
    const target = this.target;
    if (!target) return;
    const body = JSON.stringify({ execution_id: executionId(this.runId, target), client: target.client, ...span });
    const request = this.fetchFn(`${target.url}/_osp/span`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
      .then(() => undefined)
      .catch(() => undefined);
    this.pending.add(request);
    void request.then(() => this.pending.delete(request));
  }
}
