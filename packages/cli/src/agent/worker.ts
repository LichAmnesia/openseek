// Background worker loop (AGENT-RUNTIME.md C9–C13). One process per run.
// The run's messages live in the store, so `agent send` can resume a finished
// run and a crashed worker leaves an inspectable transcript behind.

import type { LLMProvider, OpenSeekMessage } from "@openseek/provider";
import {
  combinePolicies,
  createCommandPolicy,
  createPathPolicy,
  runSession,
  type SessionState,
  type ToolPolicy,
} from "@openseek/session";
import type { AnyTool } from "@openseek/tool";
import { CONTEXT_OVERFLOW, ContextManager, llmSummarizer, MAX_OVERFLOW_RECOVERIES, shrinkAfterOverflow } from "./context.ts";
import { realClock, RunBudget, type WorkerClock } from "./deadline.ts";
import { BACKOFF_MS, classifyError } from "./errors.ts";
import { ModelCall, type ModelCallPurpose } from "./model-call.ts";
import { type OspTarget, type OspTerminal, ospHeaders, reportTask } from "./osp.ts";
import { OspSpans } from "./osp-spans.ts";
import { type AgentStore, type RunOutcome, type RunRow, type RunStatus, runPolicy } from "./store.ts";
import {
  createSubmitResultTool,
  NUDGE,
  outcomeOf,
  type ResultSlot,
  WORKER_DIRECTIVE,
} from "./submit-result.ts";
import { StuckDetector } from "./stuck.ts";

/** Tools that would wait on a human or flip modes — useless in a worker. */
const WORKER_EXCLUDED_TOOLS = new Set([
  "ask_user_question",
  "enter_plan_mode",
  "exit_plan_mode",
  "enter_worktree",
  "exit_worktree",
]);

/** After an abort, how long the current step may take to notice before the run ends without it. */
export const ABANDON_MS = 10_000;

/**
 * A run's budget and cancel must hold whatever a tool is doing: the session loop waits for tool results, and a tool
 * that ignores its abort signal would otherwise keep the worker, its seat and its batch forever (OPEN-ISSUES P10).
 * The abandoned step is left running; the worker process exits soon after.
 */
export async function* abandonAfterAbort<T>(src: AsyncIterable<T>, signal: AbortSignal, graceMs: number, clock: WorkerClock, onAbandon: () => void): AsyncGenerator<T> {
  const it = src[Symbol.asyncIterator]();
  let cancel = () => {};
  const expired = new Promise<"expired">((resolve) => {
    const arm = () => {
      cancel = clock.setTimer(() => resolve("expired"), graceMs);
    };
    if (signal.aborted) arm();
    else signal.addEventListener("abort", arm, { once: true });
  });
  try {
    for (;;) {
      const r = await Promise.race([it.next(), expired]);
      if (r === "expired") {
        onAbandon();
        return;
      }
      if (r.done) return;
      yield r.value;
    }
  } finally {
    cancel();
  }
}

export interface WorkerDeps {
  store: AgentStore;
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  baseURL?: string;
  tools: Map<string, AnyTool>;
  osp: OspTarget | null;
  /** Initial wire messages when the run has none yet (system + user). */
  initialMessages: (row: RunRow) => OpenSeekMessage[];
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  fetchFn?: typeof fetch;
  backoffMs?: readonly number[];
  /** External abort (SIGTERM → cancel). */
  signal?: AbortSignal;
  /** Receives the run's composed tool policy (so in-process sub-agents inherit it). */
  onPolicy?: (policy: ToolPolicy) => void;
  /** Real model window when known better than the provider's static capability. */
  contextWindow?: number;
  clock?: WorkerClock;
  /** Per-request wait still charged to the run's budget (default TTFT_BASELINE_MS). */
  ttftBaselineMs?: number;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

function lastAssistantText(messages: OpenSeekMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const text = m.content
      .map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? (b as { text: string }).text : ""))
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

function summarize(result: unknown): string {
  const s = typeof result === "string" ? result : JSON.stringify(result);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

export async function runWorker(runId: string, deps: WorkerDeps): Promise<RunStatus> {
  const { store } = deps;
  const row = store.getRun(runId);
  if (!row) throw new Error(`no such run: ${runId}`);
  const sleep = deps.sleep ?? defaultSleep;
  const backoff = deps.backoffMs ?? BACKOFF_MS;
  const clock = deps.clock ?? realClock;
  const started = clock.now();
  const budget = new RunBudget(row.timeout_ms, started, deps.ttftBaselineMs);
  const capability = deps.provider.capability(deps.model);

  const ctl = new AbortController();
  let stopReason: "cancel" | "timeout" | null = null;
  let timeoutError = "timeout";
  let activeTool: string | null = null;
  const onExternal = () => {
    stopReason = stopReason ?? "cancel";
    ctl.abort();
  };
  deps.signal?.addEventListener("abort", onExternal, { once: true });
  if (deps.signal?.aborted) onExternal();
  // The deadline moves while the run waits on the model, so a firing timer only
  // means "look again"; it aborts once the budget or the wall-clock cap is spent.
  let cancelTimer = () => {};
  const armTimer = () => {
    cancelTimer = clock.setTimer(() => {
      const now = clock.now();
      const expired = budget.expiry(now);
      if (!expired) return armTimer();
      if (stopReason) return;
      stopReason = "timeout";
      timeoutError = budget.describe(expired, now, activeTool);
      ctl.abort();
    }, budget.msUntilCheck(clock.now()));
  };
  armTimer();

  store.updateRun(runId, {
    status: "running",
    pid: process.pid,
    started_at: row.started_at ?? started,
    flags: "",
    error: null,
    provider: deps.provider.id,
    model: deps.model,
  });
  store.appendEvent(runId, "status", { status: "running", pid: process.pid });
  void reportTask(deps.osp, runId, "running", { name: row.name }, deps.fetchFn);

  let modelWait = row.model_wait_ms;
  const endWait = (source: "request" | "backoff") => {
    const wait = budget.endWait(clock.now());
    if (wait === null) return;
    modelWait += wait;
    store.updateRun(runId, { model_wait_ms: modelWait });
    if (wait > budget.baselineMs) {
      store.appendEvent(runId, "model-wait", { source, waitMs: wait, totalWaitMs: modelWait, creditedMs: budget.credit(clock.now()) });
    }
  };

  const stuck = new StuckDetector();
  const slot: ResultSlot = { value: null };
  const tools = new Map([...deps.tools].filter(([n]) => !WORKER_EXCLUDED_TOOLS.has(n)));
  const writeRoots: string[] = [row.cwd, ...JSON.parse(row.write_roots_json)];
  const rp = runPolicy(row);
  tools.set("submit_result", createSubmitResultTool(slot, { findings: rp.findings === true }) as unknown as AnyTool);
  const policy = combinePolicies(
    createPathPolicy(row.cwd, {
      writeRoots,
      ...(rp.writePaths ? { writePaths: rp.writePaths } : {}),
      readRoots: JSON.parse(row.read_roots_json),
      onDeny: (req, message) => {
        stuck.noteDeny(undefined, message);
        store.appendEvent(runId, "policy-deny", { tool: req.name, message });
      },
    }),
    createCommandPolicy(row.cwd, {
      roots: writeRoots,
      allowRules: rp.allowRules,
      enableRules: rp.enableRules,
      denyCommands: rp.denyCommands,
      onDeny: (req, message, rule) => {
        stuck.noteDeny(rule, message);
        store.appendEvent(runId, "policy-deny", { tool: req.name, rule, message });
      },
    }),
  );
  deps.onPolicy?.(policy);

  let messages: OpenSeekMessage[] = row.messages_json
    ? (JSON.parse(row.messages_json) as OpenSeekMessage[])
    : deps.initialMessages(row);
  let turns = row.turns;
  let tokensIn = row.tokens_in;
  let tokensOut = row.tokens_out;
  let lastPromptTokens = row.last_prompt_tokens;
  let nudged = false;
  let retries = 0;
  let overflows = 0;
  let turnSteps = 0;
  let final: { status: RunStatus; outcome: RunOutcome; result?: unknown; error?: string; osp: OspTerminal };

  const extraHeaders = deps.osp ? ospHeaders(runId, deps.osp) : undefined;
  const ospSpans = new OspSpans(deps.osp, runId, () => clock.now(), deps.fetchFn);
  const startCall = (purpose: ModelCallPurpose) =>
    new ModelCall({
      purpose,
      model: deps.model,
      now: () => clock.now(),
      proxied: extraHeaders !== undefined,
      emit: (data) => {
        store.appendEvent(runId, "model-call", data);
        ospSpans.modelCall(data);
      },
    });
  const contextWindow = deps.contextWindow ?? capability.contextWindow;
  const context = new ContextManager(
    contextWindow,
    llmSummarizer({
      provider: deps.provider,
      model: deps.model,
      capability,
      window: contextWindow,
      signal: ctl.signal,
      apiKey: deps.apiKey,
      baseURL: deps.baseURL,
      extraHeaders,
      startCall: () => startCall("summary"),
      onRequest: () => budget.beginWait(clock.now()),
      onFirstOutput: () => endWait("request"),
      onDone: () => endWait("request"),
      onUsage: (input, output) => {
        tokensIn += input;
        tokensOut += output;
      },
    }),
  );

  // One iteration = one model request and the tools it called. The worker owns
  // this loop (rather than runSession's internal one) so a failed request loses
  // only itself, every request can be compacted and timed, and `usage` is that
  // single request's, not a sum over the turn.
  for (;;) {
    if (ctl.signal.aborted) {
      final = stopReason === "timeout"
        ? { status: "failed", outcome: "failure", error: timeoutError, osp: "timed_out" }
        : { status: "cancelled", outcome: "unknown", osp: "cancelled" };
      break;
    }
    const prepared = await context.prepare(messages);
    messages = prepared.messages;
    if (prepared.cleared) store.appendEvent(runId, "compact", { strategy: "clear-results", ...prepared.cleared });
    if (prepared.compaction) store.appendEvent(runId, "compact", { strategy: "summary", ...prepared.compaction });
    if (prepared.compactError) store.appendEvent(runId, "compact-failed", { message: prepared.compactError.slice(0, 300) });

    const sent = messages;
    const state: SessionState = { messages, mode: "yolo", reasoningEffort: "off", model: deps.model, provider: deps.provider.id };
    let turnErr: unknown = null;
    let text = "";
    let lastBeat = 0;
    let calledTools = false;
    // A retry leaves flags=retrying; the first sign of model progress clears it
    // (the Fleet breaker counts these runs).
    let recovering = retries > 0;
    const recovered = () => {
      if (!recovering) return;
      recovering = false;
      store.updateRun(runId, { flags: "" });
      store.appendEvent(runId, "retry-recovered", { after: retries });
    };
    budget.beginWait(clock.now());
    const call = startCall("step");
    for await (const ev of abandonAfterAbort(runSession(state, {
      provider: deps.provider,
      model: deps.model,
      tools,
      capability,
      signal: ctl.signal,
      apiKey: deps.apiKey,
      baseURL: deps.baseURL,
      cwd: row.cwd,
      maxSteps: 1,
      toolPolicy: policy,
      keepCompletedOnError: true,
      onFirstOutput: () => {
        call.firstOutput();
        endWait("request");
      },
      ...(extraHeaders ? { extraHeaders: { ...extraHeaders, ...call.headers } } : {}),
    }), ctl.signal, ABANDON_MS, clock, () => {
      store.appendEvent(runId, "tool-abandoned", { tool: activeTool, afterMs: ABANDON_MS });
    })) {
      call.observe(ev);
      if (ev.type !== "error" && ev.type !== "cancelled") recovered(); // any streamed output = the provider answered
      if (ev.type === "text-delta") {
        text += ev.delta;
        if (clock.now() - lastBeat > 5000) {
          lastBeat = clock.now();
          store.updateRun(runId, { last_event_at: lastBeat });
        }
      } else if (ev.type === "tool-call") {
        activeTool = ev.call.name;
        store.updateRun(runId, { active_tool: ev.call.name });
        store.appendEvent(runId, "tool-call", { id: ev.call.id, name: ev.call.name, input: summarize(ev.call.input) });
        ospSpans.toolStart(ev.call.id, ev.call.name, call.id);
      } else if (ev.type === "tool-result") {
        activeTool = null;
        stuck.noteResult(ev.result.name, ev.result.result);
        store.updateRun(runId, { active_tool: null });
        store.appendEvent(runId, "tool-result", { id: ev.result.id, name: ev.result.name, kind: ev.result.result.kind, out: summarize(ev.result.result) });
        ospSpans.toolEnd(ev.result.id, ev.result.result.kind === "error");
      } else if (ev.type === "assistant-turn") {
        messages = [...messages, ...ev.messages];
        calledTools = ev.messages.some((m) => m.content.some((b) => b.type === "tool_call"));
      } else if (ev.type === "turn-end") {
        tokensIn += ev.usage?.inputTokens ?? 0;
        tokensOut += ev.usage?.outputTokens ?? 0;
        if (ev.usage?.inputTokens) {
          lastPromptTokens = ev.usage.inputTokens;
          context.observe(ev.usage.inputTokens, sent);
        }
      } else if (ev.type === "error") {
        turnErr = ev.err;
      }
    }
    endWait("request"); // a request that died (or was aborted) before any output
    call.finish(turnErr, ctl.signal.aborted);
    if (text.trim()) store.appendEvent(runId, "text", { text: text.slice(0, 4000) });

    if (turnErr && !ctl.signal.aborted) {
      const c = classifyError(turnErr);
      if (CONTEXT_OVERFLOW.test(c.message)) {
        let shrunk = { messages, cleared: 0 };
        while (shrunk.cleared === 0 && overflows < MAX_OVERFLOW_RECOVERIES) {
          shrunk = shrinkAfterOverflow(messages, contextWindow, overflows);
          overflows += 1;
        }
        if (shrunk.cleared > 0) {
          messages = shrunk.messages;
          store.updateRun(runId, { messages_json: JSON.stringify(messages) });
          store.appendEvent(runId, "compact", { strategy: "overflow", results: shrunk.cleared, attempt: overflows });
          continue;
        }
      }
      if (c.retryable && retries < backoff.length) {
        const wait = backoff[retries] ?? 0;
        retries += 1;
        store.updateRun(runId, { flags: "retrying", messages_json: JSON.stringify(messages) });
        store.appendEvent(runId, "retry", { attempt: retries, kind: c.kind, waitMs: wait, message: c.message });
        budget.beginWait(clock.now());
        await sleep(wait, ctl.signal);
        endWait("backoff");
        continue;
      }
      final = { status: "failed", outcome: "failure", error: `${c.kind}: ${c.message}`, osp: "failed" };
      break;
    }
    if (ctl.signal.aborted) continue;

    retries = 0;
    turnSteps += 1;
    const turnOver = slot.value !== null || !calledTools || turnSteps >= row.max_steps;
    if (turnOver) {
      turns += 1;
      turnSteps = 0;
    }
    store.updateRun(runId, { flags: "", turns, tokens_in: tokensIn, tokens_out: tokensOut, last_prompt_tokens: lastPromptTokens, messages_json: JSON.stringify(messages) });

    if (slot.value) {
      final = { status: "completed", outcome: outcomeOf(slot.value), result: slot.value, osp: "completed" };
      break;
    }
    if (stuck.verdict) {
      const { kind, key, count, reason } = stuck.verdict;
      store.appendEvent(runId, "stuck", { kind, key, count, reason });
      final = { status: "failed", outcome: "failure", error: `stuck: ${reason}`, osp: "failed" };
      break;
    }
    if (!turnOver) continue;
    if (!nudged) {
      nudged = true;
      messages = [...messages, { role: "user", content: [{ type: "text", text: NUDGE }] }];
      store.appendEvent(runId, "user", { text: NUDGE, auto: true });
      continue;
    }
    final = {
      status: "completed",
      outcome: "unknown",
      result: { status: "done", summary: lastAssistantText(messages) || "(no answer)", submitted: false },
      osp: "completed",
    };
    break;
  }

  cancelTimer();
  deps.signal?.removeEventListener("abort", onExternal);
  const ended = clock.now();
  // Before the run turns terminal: Fleet acts on that, and its "verified" verdict must reach osp after this report.
  await ospSpans.flush();
  await reportTask(deps.osp, runId, final.osp, { name: row.name, outcome: final.outcome, durationMs: ended - started }, deps.fetchFn);
  store.updateRun(runId, {
    status: final.status,
    outcome: final.outcome,
    flags: "",
    active_tool: null,
    ended_at: ended,
    error: final.error ?? null,
    result_json: final.result === undefined ? null : JSON.stringify(final.result),
    messages_json: JSON.stringify(messages),
    turns,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    last_prompt_tokens: lastPromptTokens,
    model_wait_ms: modelWait,
  });
  store.appendEvent(runId, final.status === "completed" ? "result" : "status", {
    status: final.status,
    outcome: final.outcome,
    modelWaitMs: modelWait,
    ...(final.error ? { error: final.error } : {}),
  });
  return final.status;
}

export { WORKER_DIRECTIVE };
