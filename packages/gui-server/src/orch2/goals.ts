// `/goal <criteria>` (upstream composer goals): the agent keeps working across turns until the
// goal is met. Upstream hands goals to Codex/Claude/OpenCode natively; OpenSeek runs every agent
// through its own adapters, so the server keeps the goal itself and works with any provider:
// after each run on an active goal it checks the reply for the agent's verdict and, while the
// goal is open, sends the agent a continuation notice (an agent message, folded in the timeline).
// `/goal` shows it, `/goal clear` drops it, `/goal pause` / `/goal resume` hold and continue it;
// Stop pauses it, as Codex does.
import { parseGoalCommand } from "@openseek-gui/contracts";

import type { Json, RunDoc, ThreadDoc } from "./store.ts";

export const GOAL_COMPLETE = "GOAL COMPLETE";
export const GOAL_BLOCKED = "GOAL BLOCKED";
/** The composer's `/goal` entry; every provider offers it, since the server keeps goals. */
export const GOAL_SLASH_COMMAND = {
  name: "goal",
  description: "Keep working until a goal is met",
  input: { hint: "criteria, or clear / pause / resume" },
} as const;

/** Continuations one goal may take before it stops on its budget. */
export const MAX_GOAL_CHECKS = 25;

export interface ThreadGoal {
  objective: string;
  status: "active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete";
  tokensUsed?: number;
  timeUsedSeconds?: number;
  checks?: number;
  lastCheck?: string;
}

const RULES = `When the goal is fully met, end your reply with a line \`${GOAL_COMPLETE}\`. If you cannot go on without the user, end it with \`${GOAL_BLOCKED}: <why>\`. Otherwise keep working; you will be asked to continue.`;

export function goalPrompt(objective: string, request: string | null): string {
  const head = request === null ? "" : `${request}\n\n`;
  return `${head}Goal: ${objective}\n\nWork toward this goal across as many turns as it takes. ${RULES}`;
}

export function continuationPrompt(goal: ThreadGoal): string {
  return `Continue working toward the goal: ${goal.objective}\n\n${RULES}`;
}

/** What a user message does to the thread's goal: null when it is not a `/goal` command. */
export function applyGoalCommand(
  doc: ThreadDoc,
  message: { readonly text: string; readonly attachments?: ReadonlyArray<unknown> },
): { readonly run: boolean; readonly prompt?: string } | null {
  const command = parseGoalCommand(message);
  if (command === null) return null;
  const goal = doc.goal ?? null;
  switch (command.type) {
    case "show":
      return { run: false };
    case "clear":
      doc.goal = null;
      return { run: false };
    case "pause":
      if (goal && goal.status === "active") goal.status = "paused";
      return { run: false };
    case "resume":
      if (!goal || goal.status === "complete") return { run: false };
      goal.status = "active";
      return { run: true, prompt: continuationPrompt(goal) };
    case "set":
      doc.goal = { objective: command.objective, status: "active", tokensUsed: 0, timeUsedSeconds: 0, checks: 0 };
      return { run: true, prompt: goalPrompt(command.objective, null) };
  }
}

/** After a run on an active goal: its verdict, and whether to send the agent on. */
export function afterGoalRun(
  doc: ThreadDoc,
  run: RunDoc,
): { readonly continueWith: string } | null {
  const goal = doc.goal;
  if (!goal || goal.status !== "active") return null;
  const usage = run.usage;
  if (usage) {
    goal.tokensUsed =
      (goal.tokensUsed ?? 0) +
      usage.uncachedInputTokens +
      usage.cachedInputTokens +
      usage.cacheCreationTokens +
      usage.outputTokens;
  }
  if (run.startedAt && run.completedAt) {
    goal.timeUsedSeconds =
      (goal.timeUsedSeconds ?? 0) +
      Math.max(0, Math.round((Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000));
  }
  goal.checks = (goal.checks ?? 0) + 1;
  const reply = [...doc.items]
    .reverse()
    .find((item: Json) => item.runId === run.id && item.type === "assistant_message");
  const text = String(reply?.text ?? "");
  if (run.status === "interrupted") {
    goal.status = "paused";
    return null;
  }
  if (run.status === "failed") {
    goal.status = "blocked";
    goal.lastCheck = run.error ?? "The run failed.";
    return null;
  }
  if (text.includes(GOAL_COMPLETE)) {
    goal.status = "complete";
    return null;
  }
  const blocked = text.indexOf(GOAL_BLOCKED);
  if (blocked >= 0) {
    goal.status = "blocked";
    goal.lastCheck = text.slice(blocked + GOAL_BLOCKED.length).replace(/^[:\s]+/, "").trim() || "Blocked.";
    return null;
  }
  if (goal.checks >= MAX_GOAL_CHECKS) {
    goal.status = "budget_limited";
    return null;
  }
  // The user's queued messages go first; the goal picks up after them.
  if (doc.runs.some((candidate) => candidate.status === "queued")) return null;
  return { continueWith: continuationPrompt(goal) };
}
