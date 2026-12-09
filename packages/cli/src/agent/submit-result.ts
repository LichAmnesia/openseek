// `submit_result` (AGENT-RUNTIME.md C10): the worker's only structured
// delivery channel. The scheduler/CLI reads the payload from the event
// stream — never "the newest file on disk".

import { z } from "zod";
import type { Tool, ToolResult } from "@openseek/tool";
import type { RunOutcome } from "./store.ts";

export const submitResultSchema = z.object({
  status: z
    .enum(["done", "blocked", "failed"])
    .describe("done = task complete; blocked = cannot proceed without a decision; failed = gave up"),
  summary: z.string().min(1).describe("One-paragraph answer / summary of what was done."),
  details: z.string().optional().describe("Optional longer report, evidence, or blocker description."),
  files: z.array(z.string()).optional().describe("Files created or changed (repo-relative)."),
});

export const REVIEW_SEVERITIES = ["wrong", "misleading", "minor"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const reviewFindingSchema = z.object({
  where: z.string().min(1).describe("File, tool or location of the problem."),
  severity: z.enum(REVIEW_SEVERITIES).describe("wrong = factual or functional error; misleading = would lead a reader astray; minor = wording or style."),
  quote: z.string().min(1).describe("The exact text or code in question."),
  problem: z.string().min(1).describe("What is wrong with it."),
  evidence: z.string().min(1).describe("How you know: a source, a calculation, a command and its output."),
  suggested_fix: z.string().min(1).describe("What it should be."),
});
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

const reviewResultSchema = submitResultSchema.extend({
  findings: z.array(reviewFindingSchema).optional().describe("Required with status=done: every problem found; an empty list if none."),
});

export type SubmittedResult = z.infer<typeof submitResultSchema> & { findings?: ReviewFinding[] };

export function outcomeOf(r: SubmittedResult): RunOutcome {
  if (r.status === "done") return "success";
  if (r.status === "blocked") return "partial";
  return "failure";
}

export interface ResultSlot {
  value: SubmittedResult | null;
}

/** Review runs (RunPolicy.findings) must deliver findings: refused here, so the model fixes it instead of spending a retry. */
export function createSubmitResultTool(slot: ResultSlot, opts: { findings?: boolean } = {}): Tool<typeof submitResultSchema> {
  if (opts.findings) {
    return {
      name: "submit_result",
      description:
        "Deliver your review result. Call exactly once when finished (or blocked / failed). With status=done, `findings` is required: " +
        "every problem you found, or an empty list. The task ends after this call.",
      inputSchema: reviewResultSchema as unknown as typeof submitResultSchema,
      permission: "auto",
      async call(input): Promise<ToolResult> {
        const r = input as SubmittedResult;
        if (r.status === "done" && !r.findings) return { kind: "error", message: "status=done requires `findings`: list every problem, or pass an empty list if there are none." };
        slot.value = r;
        return { kind: "text", text: `result recorded (status=${r.status}). Stop now.` };
      },
    };
  }
  return {
    name: "submit_result",
    description:
      "Deliver your final result for this background task. Call exactly once when finished " +
      "(or blocked / failed). The task ends after this call.",
    inputSchema: submitResultSchema,
    permission: "auto",
    async call(input): Promise<ToolResult> {
      slot.value = input;
      return { kind: "text", text: `result recorded (status=${input.status}). Stop now.` };
    },
  };
}

export const WORKER_DIRECTIVE =
  "You are running as a non-interactive background worker. Nobody can answer questions " +
  "mid-task: decide sensibly and keep going. Paths outside the workspace roots are rejected " +
  "with an error — use paths relative to the working directory. When you are finished " +
  "(or blocked, or giving up), call the submit_result tool exactly once with your final answer.";

export const NUDGE =
  "You have not called submit_result. Call it now with your final answer " +
  "(status=blocked if you cannot finish, status=failed if you gave up).";
