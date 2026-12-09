// Values scripts/build.ts injects into packages/cli/src/build-info.ts.

import { spawnSync } from "node:child_process";

function git(args: string[], cwd?: string): string | null {
  const r = spawnSync("git", args, { encoding: "utf8", cwd, timeout: 10_000 });
  return r.status === 0 ? r.stdout : null;
}

/** Short HEAD SHA, "-dirty" when tracked files differ, "unknown" outside a git checkout. */
export function gitShortSha(cwd?: string): string {
  const sha = git(["rev-parse", "--short", "HEAD"], cwd)?.trim();
  if (!sha) return "unknown";
  const status = git(["status", "--porcelain", "--untracked-files=no"], cwd);
  return status?.trim() ? `${sha}-dirty` : sha;
}

/** UTC ISO to the minute: 2026-11-06T03:05Z. */
export function buildTimestamp(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 16)}Z`;
}

export function buildDefines(sha: string = gitShortSha(), now: Date = new Date()): Record<string, string> {
  return {
    __OPENSEEK_BUILD_SHA__: JSON.stringify(sha),
    __OPENSEEK_BUILD_TIME__: JSON.stringify(buildTimestamp(now)),
  };
}
