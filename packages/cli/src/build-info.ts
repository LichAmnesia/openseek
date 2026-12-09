// Build identity (OPEN-ISSUES O-2). scripts/build.ts replaces the two globals
// below at bundle time; running from source leaves them undefined, which is
// what "dev" means. Kept dependency-free so the Fleet daemon can record it.

import rootPkg from "../../../package.json" with { type: "json" };

declare const __OPENSEEK_BUILD_SHA__: string | undefined;
declare const __OPENSEEK_BUILD_TIME__: string | undefined;

export interface BuildInfo {
  /** package.json version. */
  version: string;
  /** Short git SHA, with "-dirty" if the tree had changes; null in dev. */
  sha: string | null;
  /** UTC build time like 2026-11-06T03:05Z; null in dev. */
  builtAt: string | null;
  /** True when running from source (no build). */
  dev: boolean;
}

export function buildInfo(): BuildInfo {
  const sha = typeof __OPENSEEK_BUILD_SHA__ === "string" ? __OPENSEEK_BUILD_SHA__ : null;
  const builtAt = typeof __OPENSEEK_BUILD_TIME__ === "string" ? __OPENSEEK_BUILD_TIME__ : null;
  return { version: (rootPkg as { version: string }).version, sha, builtAt, dev: sha === null };
}

/** `openseek 0.0.11 (68bf1c8, 2026-11-06T03:05Z)`, or `openseek 0.0.11 (dev)` from source. */
export function formatVersion(info: BuildInfo = buildInfo()): string {
  if (info.dev) return `openseek ${info.version} (dev)`;
  return `openseek ${info.version} (${info.sha}, ${info.builtAt})`;
}
