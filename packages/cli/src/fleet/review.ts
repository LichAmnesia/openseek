// Review stages (FLEET.md §8): a fresh, read-only worker, usually on another model, checks a job's artifacts and
// reports structured findings. Blocking findings become the job's repair sheet; the writer stage runs again with it.

import { type ReviewFinding, type ReviewSeverity, reviewFindingSchema } from "../agent/submit-result.ts";

export const DEFAULT_REPAIR_ON: ReviewSeverity[] = ["wrong", "misleading"];
/** Repairs before a job with blocking findings holds. Each repair is checked by a new review. */
export const DEFAULT_REVIEW_REPAIRS = 2;
const FIELD_CHARS = 1500;
const SHEET_CHARS = 30_000;

export const REVIEW_SUFFIX =
  "\n\nYou are an independent reviewer. You see the artifacts only, not how they were made or any earlier review. " +
  "Check them yourself; you cannot change files under the working directory. Report in submit_result: status=done with `findings`, " +
  "one entry per problem, or an empty list if you found none. Severity: wrong = a factual or functional error; " +
  "misleading = technically defensible but would lead a reader astray; minor = wording or style. " +
  "Only report what you can support: quote the text and give the evidence. Use status=failed only if you could not do the review.";

export function parseFindings(raw: unknown): ReviewFinding[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ReviewFinding[] = [];
  for (const f of raw) {
    const p = reviewFindingSchema.safeParse(f);
    if (!p.success) return null;
    out.push(p.data);
  }
  return out;
}

export function severityCounts(findings: ReviewFinding[]): Record<ReviewSeverity, number> {
  const counts: Record<ReviewSeverity, number> = { wrong: 0, misleading: 0, minor: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

/** The findings a repair must deal with, worst first. */
export function blockingFindings(findings: ReviewFinding[], repairOn: ReviewSeverity[] = DEFAULT_REPAIR_ON): ReviewFinding[] {
  const rank: Record<ReviewSeverity, number> = { wrong: 0, misleading: 1, minor: 2 };
  return findings.filter((f) => repairOn.includes(f.severity)).sort((a, b) => rank[a.severity] - rank[b.severity]);
}

const clip = (s: string): string => (s.length > FIELD_CHARS ? `${s.slice(0, FIELD_CHARS)}…` : s);

/** The repair sheet. Only blocking findings, so a writer is never sent back over style. */
export function repairSheet(stageId: string, findings: ReviewFinding[]): string {
  const lines = [`Independent review (${stageId}) found ${findings.length} problem(s) to fix:`];
  let used = lines[0]?.length ?? 0;
  for (const [i, f] of findings.entries()) {
    const item = `\n${i + 1}. [${f.severity}] ${clip(f.where)}\n   Quote: ${clip(f.quote)}\n   Problem: ${clip(f.problem)}\n   Evidence: ${clip(f.evidence)}\n   Suggested fix: ${clip(f.suggested_fix)}`;
    if (used + item.length > SHEET_CHARS) {
      lines.push(`\n…and ${findings.length - i} more; the next review will report any still there.`);
      break;
    }
    lines.push(item);
    used += item.length;
  }
  lines.push("\nCheck each one yourself before changing anything. Fix those that hold up, then call submit_result again; say in your summary which you rejected and why.");
  return lines.join("\n");
}
