// Shared by the native agent runners (claude / codex / acp): the fleet-result reply contract,
// write-scope checks against the files an agent reports, and git-based change detection for read-only stages.
// External agents have no submit_result tool, so they end their reply with a ```fleet-result JSON block.

import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { outsideWritePaths } from "@openseek/session";
import type { RunPolicy } from "./store.ts";
import { reviewFindingSchema, type SubmittedResult, submitResultSchema } from "./submit-result.ts";

export interface DirectiveOpts {
  findings?: boolean;
  /** undefined = no scope; [] = read-only (review stages); else the allowed globs. */
  writePaths?: string[];
  noDelete?: boolean;
}

export function fleetDirective(opts: DirectiveOpts): string {
  const finding =
    '{"where":"file:line","severity":"wrong|misleading|minor","quote":"exact text","problem":"what is wrong","evidence":"how you know","suggested_fix":"what it should be"}';
  const fields = opts.findings
    ? `{"status":"done|blocked|failed","summary":"one paragraph","details":"optional","files":[],"findings":[${finding}]}`
    : '{"status":"done|blocked|failed","summary":"one paragraph","details":"optional","files":["every/file/you/changed"]}';
  const readOnly = Array.isArray(opts.writePaths) && opts.writePaths.length === 0;
  return [
    "",
    "---",
    "You are running as a non-interactive background worker for OpenSeek Fleet. Nobody can answer questions mid-task:",
    "decide sensibly and keep going. Do not push, publish, or touch anything outside the working directory.",
    ...(opts.noDelete
      ? [
          "Do not delete, move or restore files (no rm, trash, mv over files, git restore/checkout/clean).",
        ]
      : []),
    ...(readOnly
      ? [
          "This stage is READ-ONLY: do not create, change or delete any file. Report problems instead of fixing them.",
        ]
      : []),
    ...(!readOnly && opts.writePaths?.length
      ? [
          `Write scope: change only ${opts.writePaths.join(", ")} (relative to the working directory).`,
        ]
      : []),
    "You have no submit_result tool. Wherever these instructions say to call submit_result, instead END your final",
    "message with exactly one fenced block like this (valid JSON, nothing after it; list files relative to the working directory):",
    "```fleet-result",
    fields,
    "```",
    "status: done = finished and checked; blocked = needs a decision; failed = gave up.",
    "files = only the files you CHANGED (created, edited or deleted), never files you only read.",
    ...(opts.findings
      ? [
          "With status=done, `findings` is required: every problem you found, or [] if none. Every finding field must be non-empty.",
        ]
      : []),
  ].join("\n");
}


const OPEN = "```fleet-result";

/**
 * The last fleet-result block of a reply, validated. Only the LAST opener counts (an unclosed final block never falls
 * back to an earlier one); closing fences are tried in order, so ``` inside a JSON string does not end the block.
 */
export function parseFleetResult(
  text: string,
  findings: boolean,
): { result: SubmittedResult } | { error: string } {
  const at = text.lastIndexOf(OPEN);
  if (at < 0) return { error: "no fleet-result block" };
  const body = text.slice(at + OPEN.length);
  let raw: unknown;
  let lastErr = "the block is not closed with ```";
  for (let i = body.indexOf("```"); i >= 0; i = body.indexOf("```", i + 3)) {
    try {
      raw = JSON.parse(body.slice(0, i).trim());
      break;
    } catch (e) {
      lastErr = `fleet-result is not valid JSON: ${(e as Error).message}`;
    }
  }
  if (raw === undefined) return { error: lastErr };
  const base = submitResultSchema.safeParse(raw);
  if (!base.success)
    return {
      error: `fleet-result does not match the schema: ${base.error.issues[0]?.message ?? "invalid"}`,
    };
  const result: SubmittedResult = base.data;
  const f = (raw as { findings?: unknown }).findings;
  if (f !== undefined) {
    const parsed = reviewFindingSchema.array().safeParse(f);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        error: `fleet-result findings do not match the schema at ${issue?.path.join(".") ?? "?"}: ${issue?.message ?? "invalid"}`,
      };
    }
    result.findings = parsed.data;
  }
  if (findings && result.status === "done" && !result.findings)
    return { error: "status=done requires findings" };
  return { result };
}

/** Reported files that break the write scope: outside cwd, anything when read-only, or outside the globs. */
export function scopeViolations(
  files: string[],
  cwd: string,
  writePaths: string[] | undefined,
): string[] {
  if (writePaths === undefined) return files.filter((f) => outsideCwd(f, cwd));
  return files.filter((f) => {
    if (outsideCwd(f, cwd)) return true;
    if (writePaths.length === 0) return true;
    return outsideWritePaths(resolve(cwd, f), cwd, writePaths);
  });
}

export function outsideCwd(file: string, cwd: string): boolean {
  const rel = relative(cwd, resolve(cwd, file));
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/** Content fingerprint of every dirty / untracked file under cwd (path relative to cwd → hash), or null outside git. */
export type DirtyState = (cwd: string) => Map<string, string> | null;

/** A run error that is the provider's capacity, not the task. */
export const PROVIDER_LIMIT =
  /usage limit|rate[ _-]?limit(?:ed|_error)?\b|too many requests|\b429 too many|\bstatus(?: code)?:? ?(?:429|5\d\d)\b|\bhttp (?:429|5\d\d)\b|overloaded(?:_error)?\b|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota|insufficient[_ ]quota|service unavailable|temporarily unavailable|try again later|session limit reached|(?:5-hour|weekly|daily) limit reached|api error: (?:429|5\d\d)\b|api error: connection error|request timed out|stream disconnected before completion/i;

export function lastUserText(messagesJson: string | null): { text: string | null; count: number } {
  if (!messagesJson) return { text: null, count: 0 };
  try {
    const msgs = JSON.parse(messagesJson) as {
      role: string;
      content?: { type: string; text?: string }[];
    }[];
    const users = msgs.filter((m) => m?.role === "user");
    const last = users.at(-1);
    return {
      text: last ? (last.content ?? []).map((c) => c.text ?? "").join("\n") : null,
      count: users.length,
    };
  } catch {
    return { text: null, count: 0 };
  }
}

/**
 * Check the files a finished agent reported against the stage's write scope. On a read-only stage in git, a reported
 * file counts only if its content really changed during the run (agents also list files they only read).
 * Mutates `result` (status failed + details) when the scope was broken.
 */
export function checkReportedFiles(
  result: SubmittedResult,
  cwd: string,
  policy: RunPolicy,
  before: Map<string, string> | null,
  dirtyState: DirtyState,
  event: (kind: string, data: Record<string, unknown>) => void,
): void {
  const readOnly = Array.isArray(policy.writePaths) && policy.writePaths.length === 0;
  let reported = result.files ?? [];
  if (readOnly && !before) {
    // Not a git work tree: the file list cannot be checked against real changes, so it is only recorded.
    if (reported.length) event("readonly-unverified", { files: reported.slice(0, 50) });
    reported = reported.filter((f) => outsideCwd(f, cwd));
  } else if (readOnly && before) {
    // Agents also list files they only read: count a file only if its content really changed during the run.
    const after = dirtyState(cwd) ?? new Map<string, string>();
    const changed = (rel: string) => (before.get(rel) ?? "clean") !== (after.get(rel) ?? "clean");
    reported = reported.filter(
      (f) => outsideCwd(f, cwd) || changed(relative(cwd, resolve(cwd, f))),
    );
    // Changes it did not report are recorded, not failed: in a shared cwd another job may have made them.
    const moved = [...new Set([...before.keys(), ...after.keys()])].filter(changed);
    if (moved.length) event("readonly-changes", { files: moved.slice(0, 50) });
  }
  const bad = scopeViolations(reported, cwd, policy.writePaths);
  if (bad.length) {
    result.status = "failed";
    const what =
      Array.isArray(policy.writePaths) && policy.writePaths.length === 0
        ? "This stage is read-only but these files were changed"
        : "Wrote outside this stage's write scope";
    result.details = `${result.details ? `${result.details}\n\n` : ""}${what}: ${bad.join(", ")}`;
  }
}

// ---- git (not used by unit tests that inject DirtyState) ----

/** git status of cwd with a content hash per dirty / untracked path; null when cwd is not in a git work tree. */
export const gitDirtyState: DirtyState = (cwd) => {
  const st = Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
  ]);
  if (st.exitCode !== 0) return null;
  const top = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--show-toplevel"])
    .stdout.toString()
    .trim();
  const realCwd = realpathSync(cwd);
  const parts = st.stdout.toString().split("\0");
  const present: { rel: string; abs: string }[] = [];
  const map = new Map<string, string>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? "";
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    if (code.startsWith("R") || code.startsWith("C")) i++; // the next field is the rename source
    const abs = join(top, entry.slice(3));
    const rel = relative(realCwd, abs); // git reports real paths (/private/var vs /var on macOS)
    if (existsSync(abs) && !statSync(abs).isDirectory()) present.push({ rel, abs });
    else map.set(rel, "missing");
  }
  if (present.length) {
    // one git process for every file, not one per file
    const h = Bun.spawnSync(["git", "-C", cwd, "hash-object", "--stdin-paths"], {
      stdin: Buffer.from(present.map((p) => p.abs).join("\n")),
    });
    const hashes = h.exitCode === 0 ? h.stdout.toString().trim().split("\n") : null;
    for (const [i, p] of present.entries()) {
      let hash = hashes?.[i];
      if (!hash) {
        // the batch failed (a file vanished mid-way): hash this one on its own
        const one = Bun.spawnSync(["git", "-C", cwd, "hash-object", "--", p.abs]);
        hash = one.exitCode === 0 ? one.stdout.toString().trim() : "missing";
      }
      map.set(p.rel, hash);
    }
  }
  return map;
};
