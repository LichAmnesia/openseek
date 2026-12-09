// Native runner: a Fleet / `openseek agent` run done by an agent CLI on the user's own subscription (Claude Code,
// Codex, or any ACP agent such as grok / agy) driven directly as a subprocess — no T3 in between. The run row,
// events, gates, QA and repair stay exactly as for an OpenSeek worker; only the thing doing the work changes.
//
// Red line: the agent CLI authenticates itself. OpenSeek never reads its tokens or calls the vendor API.
//
// One worker process = one turn of the agent (plus at most one nudge turn for a missing fleet-result block);
// `agent send` resumes the agent's own session. The agent ends its reply with a ```fleet-result block. Write scope:
// enforced where the agent can (claude/codex sandboxes, ACP permission answers), and always checked against the
// files the agent reports.

import { randomUUID } from "node:crypto";
import {
  checkReportedFiles,
  type DirtyState,
  fleetDirective,
  gitDirtyState,
  lastUserText,
  PROVIDER_LIMIT,
  parseFleetResult,
} from "../fleet-result.ts";
import type { ModelCallData } from "../model-call.ts";
import { type OspTarget, type OspTerminal, reportTask } from "../osp.ts";
import { OspSpans } from "../osp-spans.ts";
import { type AgentStore, type RunOutcome, type RunStatus, runPolicy } from "../store.ts";
import { outcomeOf } from "../submit-result.ts";
import { parseNativeModel, specLabel } from "./spec.ts";
import type { NativeAdapter, NativeSpec, TurnResult, TurnSink } from "./types.ts";

export interface NativeDeps {
  store: AgentStore;
  /** Build the adapter for a validated spec (tests inject fakes). */
  adapter: (spec: NativeSpec) => NativeAdapter;
  signal?: AbortSignal;
  now?: () => number;
  env?: Record<string, string | undefined>;
  dirtyState?: DirtyState;
  osp?: OspTarget | null;
  fetchFn?: typeof fetch;
  heartbeatMs?: number;
  /** How to run this openseek (argv + dir), for agent hooks that call back into it. */
  self?: { argv: string[]; cwd: string };
}

type Final = {
  status: RunStatus;
  outcome: RunOutcome;
  result?: unknown;
  error?: string;
  osp: OspTerminal;
};

const SESSION_EVENT = "native-session";

/** Capacity wording: the shared PROVIDER_LIMIT plus plan quotas the agent CLIs print ("Individual quota reached"). */
export function isProviderLimit(text: string): boolean {
  return PROVIDER_LIMIT.test(text) || /\bquota (?:reached|exceeded|exhausted)\b/i.test(text);
}

function sessionOf(store: AgentStore, runId: string): string | null {
  let sid: string | null = null;
  for (const ev of store.events(runId, 0, 100000)) {
    if (ev.kind !== SESSION_EVENT) continue;
    try {
      sid = (JSON.parse(ev.data_json) as { session: string }).session;
    } catch {
      // ignore
    }
  }
  return sid;
}

/** A blocked result. `agentAlive`: the agent could not be stopped (Fleet must not start another one in the cwd). */
function blocked(why: string, agentAlive = false): Final {
  return {
    status: "completed",
    outcome: "partial",
    result: {
      status: "blocked",
      summary: why,
      submitted: true,
      ...(agentAlive ? { agentAlive: true } : {}),
    },
    osp: "completed",
  };
}

export async function runNative(runId: string, deps: NativeDeps): Promise<RunStatus> {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const row = store.getRun(runId);
  if (!row) throw new Error(`no such run: ${runId}`);
  const started = now();
  const provider = row.provider ?? "";
  const spans = new OspSpans(deps.osp ?? null, runId, now, deps.fetchFn);
  const live: { turn: { stop(): Promise<boolean> } | null } = { turn: null };
  const counters = { turns: row.turns, tokensIn: row.tokens_in, tokensOut: row.tokens_out };

  const finish = async (f: Final, messages?: unknown[]): Promise<RunStatus> => {
    const ended = now();
    await spans.flush();
    // Before the run turns terminal: Fleet acts on that, and its "verified" verdict must reach osp after this report.
    await reportTask(
      deps.osp ?? null,
      runId,
      f.osp,
      { name: row.name, outcome: f.outcome, durationMs: ended - started },
      deps.fetchFn,
    );
    store.updateRun(runId, {
      status: f.status,
      outcome: f.outcome,
      flags: "",
      active_tool: null,
      ended_at: ended,
      error: f.error ?? null,
      result_json: f.result === undefined ? null : JSON.stringify(f.result),
      ...(messages ? { messages_json: JSON.stringify(messages) } : {}),
    });
    store.appendEvent(runId, f.status === "completed" ? "result" : "status", {
      status: f.status,
      outcome: f.outcome,
      ...(f.error ? { error: f.error } : {}),
    });
    return f.status;
  };

  store.updateRun(runId, {
    status: "running",
    pid: process.pid,
    started_at: row.started_at ?? started,
    flags: "",
    error: null,
  });
  store.appendEvent(runId, "status", { status: "running", pid: process.pid, runner: provider });
  void reportTask(deps.osp ?? null, runId, "running", { name: row.name }, deps.fetchFn);

  let spec: NativeSpec;
  let adapter: NativeAdapter;
  try {
    spec = parseNativeModel(provider, row.model, env);
    adapter = deps.adapter(spec);
  } catch (e) {
    return finish({
      status: "failed",
      outcome: "failure",
      error: (e as Error).message,
      osp: "failed",
    });
  }
  const label = specLabel(spec);
  // Only a real model id goes back into the row: a follow-up re-parses it (never the "default" display label).
  // A "t3" row keeps its T3-style model (codex|claude|grok[/m]): that is what re-parses on a follow-up.
  if (spec.model && provider !== "t3")
    store.updateRun(runId, { model: spec.provider === "acp" ? label : spec.model });

  try {
    return await drive();
  } catch (e) {
    // Never leave the run non-terminal, nor an agent working in the cwd behind it.
    const msg = ((e as Error).message ?? String(e)).slice(0, 500);
    const stopped = live.turn ? await live.turn.stop().catch(() => false) : true;
    if (!stopped)
      return finish(
        blocked(
          `native ${provider} runner error: ${msg}; the agent process could not be stopped and may still be changing files`,
          true,
        ),
      );
    const notRunnable =
      (e as NodeJS.ErrnoException).code === "ENOENT" ||
      /ENOENT|not found|not runnable|exited \(code 127\)/.test(msg);
    // Agents also report capacity as an RPC error (turn/start, session/prompt): a provider outage, not a task failure.
    const prefix = isProviderLimit(msg) ? "rate_limit: " : notRunnable ? "provider: " : "";
    return finish({
      status: "failed",
      outcome: "failure",
      error: `${prefix}native ${provider} error: ${msg}`,
      osp: "failed",
    });
  }

  async function drive(): Promise<RunStatus> {
    if (!row) throw new Error("unreachable");
    const policy = runPolicy(row);
    const findings = policy.findings === true;
    const readOnly = Array.isArray(policy.writePaths) && policy.writePaths.length === 0;
    const dirtyState = deps.dirtyState ?? gitDirtyState;
    const before = readOnly ? dirtyState(row.cwd) : null;
    const directive = fleetDirective({
      findings,
      ...(policy.writePaths ? { writePaths: policy.writePaths } : {}),
      noDelete: (policy.enableRules ?? []).includes("no-delete"),
    });
    let session = sessionOf(store, runId);
    const users = lastUserText(row.messages_json);
    let sentText: string;
    if (!session) {
      // A follow-up sent after a failed first start must not be dropped.
      const followUp =
        users.text && users.text.trim() !== row.prompt.trim() ? `\n\n${users.text}` : "";
      sentText = row.prompt + followUp + directive;
    } else
      sentText = `${users.text ?? "Continue."}\n\n(End your reply with the fleet-result block as before.)`;
    store.appendEvent(runId, "user", { text: sentText.slice(0, 4000), via: provider });

    const prior = row.messages_json ? (JSON.parse(row.messages_json) as unknown[]) : [];
    const transcript = (reply: string) => [
      ...prior,
      ...(prior.length ? [] : [{ role: "user", content: [{ type: "text", text: sentText }] }]),
      { role: "assistant", content: [{ type: "text", text: reply }] },
    ];

    const first = await turn(sentText);
    if ("final" in first) return finish(first.final, transcript(first.reply));
    let t = first.turn;
    let reply = t.reply;
    if (t.status !== "completed") return finish(turnFailure(t), transcript(reply));
    let parsed = parseFleetResult(reply, findings);
    // An agent that only relays its plan's limit (agy: "quota reached … resets in 19h") did no work: a provider
    // outage. It counts only when a short reply from a turn without tools says so, AND the nudge gets the same.
    const limitOnly = (tr: TurnResult, tools: number) =>
      tools === 0 && tr.reply.length < 600 && isProviderLimit(tr.reply);
    const firstLimit = limitOnly(t, first.tools);
    if ("error" in parsed && session) {
      // One nudge, like submit_result refusing a bad call: the agent fixes its block instead of spending a retry.
      store.appendEvent(runId, "native-result-missing", { error: parsed.error, nudge: true });
      const again = await turn(
        `Your reply did not end with a valid fleet-result block (${parsed.error}). Reply again with ONLY the corrected \`\`\`fleet-result block.`,
      );
      if ("final" in again) return finish(again.final, transcript(reply));
      t = again.turn;
      if (t.status !== "completed") return finish(turnFailure(t), transcript(reply));
      if (firstLimit && limitOnly(t, again.tools) && "error" in parseFleetResult(t.reply, findings))
        return finish(
          turnFailure({ status: "failed", reply: t.reply, error: t.reply.trim() }),
          transcript(reply),
        );
      if (t.reply) {
        reply = `${reply}\n\n${t.reply}`;
        parsed = parseFleetResult(t.reply, findings);
      }
    }
    if ("error" in parsed) {
      store.appendEvent(runId, "native-result-missing", { error: parsed.error });
      return finish(
        {
          status: "completed",
          outcome: "unknown",
          result: { status: "done", summary: reply || "(no answer)", submitted: false },
          osp: "completed",
        },
        transcript(reply),
      );
    }
    const result = parsed.result;
    checkReportedFiles(result, row.cwd, policy, before, dirtyState, (kind, data) =>
      store.appendEvent(runId, `native-${kind}`, data),
    );
    return finish(
      { status: "completed", outcome: outcomeOf(result), result, osp: "completed" },
      transcript(reply),
    );

    /** Run one turn to completion while heartbeating, honouring cancel and the run's time budget. */
    async function turn(
      text: string,
    ): Promise<{ turn: TurnResult; tools: number } | { final: Final; reply: string }> {
      if (!row) throw new Error("unreachable");
      let reply = "";
      let tools = 0;
      // Once the turn is over (cancelled, timed out, failed), the adapter may still report: only process records
      // (needed by the reaper) are kept, so nothing lands after the run's terminal event.
      let closed = false;
      let callId = `mc_${randomUUID()}`;
      let callStart = now();
      let firstOut: number | null = null;
      const sink: TurnSink = {
        text: (chunk) => {
          if (closed) return;
          firstOut ??= now();
          reply += chunk;
          store.updateRun(runId, { last_event_at: now() });
        },
        toolStart: (id, name) => {
          if (closed) return;
          tools += 1;
          spans.toolStart(id, name, callId);
          store.updateRun(runId, { active_tool: name.slice(0, 64), last_event_at: now() });
          store.appendEvent(runId, "tool-call", { id, name: name.slice(0, 64) });
        },
        toolEnd: (id, failed) => {
          if (closed) return;
          spans.toolEnd(id, failed);
          store.updateRun(runId, { active_tool: null, last_event_at: now() });
          store.appendEvent(runId, "tool-result", { id, failed });
        },
        modelCall: (u) => {
          // Usage that arrives after a cancel or timeout still counts (it was spent).
          const endedAt = u.endedAt ?? now();
          const data: ModelCallData = {
            id: callId,
            purpose: "step",
            model: u.model ?? label,
            startedAt: u.startedAt ?? callStart,
            firstOutputAt: u.firstOutputAt !== undefined ? u.firstOutputAt : firstOut,
            endedAt,
            status: "completed",
            inputTokens: u.input,
            outputTokens: u.output,
            reasoningTokens: u.reasoning,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            proxyRequestId: null,
          };
          spans.modelCall(data);
          store.appendEvent(runId, "model-call", { ...data });
          counters.turns += 1;
          counters.tokensIn += u.input ?? 0;
          counters.tokensOut += u.output ?? 0;
          store.updateRun(runId, {
            turns: counters.turns,
            tokens_in: counters.tokensIn,
            tokens_out: counters.tokensOut,
            ...(u.input !== null ? { last_prompt_tokens: u.input } : {}),
            last_event_at: endedAt,
          });
          callId = `mc_${randomUUID()}`;
          callStart = endedAt;
          firstOut = null;
        },
        event: (kind, data) => {
          if (!closed || kind.startsWith("native-proc")) store.appendEvent(runId, kind, data);
        },
        session: (id) => {
          if (id === session) return;
          session = id;
          store.appendEvent(runId, SESSION_EVENT, { session: id, provider, agent: spec.agent });
        },
      };
      const handle = adapter.start(
        { text, session, cwd: row.cwd, policy, env, ...(deps.self ? { self: deps.self } : {}) },
        sink,
      );
      live.turn = handle;
      const hb = setInterval(
        () => store.updateRun(runId, { last_event_at: now() }),
        deps.heartbeatMs ?? 15_000,
      );
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const stopWhy = new Promise<"cancel" | "timeout">((res) => {
          if (deps.signal?.aborted) res("cancel");
          deps.signal?.addEventListener("abort", () => res("cancel"), { once: true });
          if (row.timeout_ms > 0)
            timer = setTimeout(
              () => res("timeout"),
              Math.max(0, row.timeout_ms - (now() - started)),
            );
        });
        const r = await Promise.race([
          handle.done.then(
            (v) => ({ done: v }),
            (e: unknown) => ({ err: e instanceof Error ? e : new Error(String(e)) }),
          ),
          stopWhy.then((why) => ({ why })),
        ]);
        if ("err" in r) {
          // The adapter failed mid-turn: make sure its agent is gone before the run is closed.
          const stopped = await handle.stop().catch(() => false);
          if (!stopped)
            return {
              final: blocked(
                `native ${provider} error: ${r.err.message.slice(0, 300)}; the ${spec.agent} process could not be stopped and may still be changing files`,
                true,
              ),
              reply,
            };
          throw r.err;
        }
        if ("done" in r) {
          if (r.done.survivors) {
            store.appendEvent(runId, "native-stop", { reason: "turn-end", stopped: false });
            return {
              final: blocked(
                `the ${spec.agent} turn ended but processes it started could not be stopped and may still be changing files`,
                true,
              ),
              reply,
            };
          }
          if (r.done.model && r.done.model !== spec.model) {
            store.appendEvent(runId, "native-model", { model: r.done.model });
            // The agent picked its own default: show what really ran.
            // (ACP rows keep "<agent>": the model id alone would not name the agent on a follow-up.)
            if (!spec.model && spec.provider !== "acp" && provider !== "t3")
              store.updateRun(runId, { model: r.done.model });
          }
          return { turn: r.done, tools };
        }
        const stopped = await handle.stop().catch(() => false);
        store.appendEvent(runId, "native-stop", { reason: r.why, stopped });
        const reason =
          r.why === "timeout"
            ? `timeout: run budget of ${Math.round(row.timeout_ms / 60000)} min spent (${provider})`
            : "cancelled";
        if (!stopped)
          return {
            final: blocked(
              `${reason}; the ${spec.agent} process could not be stopped and may still be changing files`,
              true,
            ),
            reply,
          };
        if (r.why === "cancel")
          return { final: { status: "cancelled", outcome: "unknown", osp: "cancelled" }, reply };
        return {
          final: { status: "failed", outcome: "failure", error: reason, osp: "timed_out" },
          reply,
        };
      } finally {
        closed = true;
        clearInterval(hb);
        if (timer) clearTimeout(timer);
        live.turn = null;
      }
    }

    function turnFailure(tr: TurnResult): Final {
      if (tr.status === "needs-input")
        return blocked(
          tr.error ??
            `The ${spec.agent} agent stopped to wait for an answer or approval that a background worker cannot give.`,
        );
      const err = (tr.error ?? "").trim() || "turn failed";
      const prefix = isProviderLimit(err) ? "rate_limit: " : "";
      return {
        status: "failed",
        outcome: "failure",
        error: `${prefix}${provider} ${spec.agent} turn failed: ${err}`.slice(0, 600),
        osp: "failed",
      };
    }
  }
}
