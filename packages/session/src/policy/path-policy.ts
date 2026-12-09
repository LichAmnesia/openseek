// PathPolicy (AGENT-RUNTIME.md C5): a ToolPolicy that keeps tool paths inside
// declared roots. Deny = immediate synthetic tool error; it never rewrites a
// path, only hints ("Did you mean …?") when a segment is a near-miss of a root.
//
// Bash is parsed (shell-parse.ts): `cd` targets, redirects, and the targets of
// writing commands (rm/mv/cp/sed -i/git -C/…) are checked, following earlier
// `cd`s. What parsing cannot see is the OS sandbox's job (C16).

import { tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { PolicyDecision, ToolPolicy, ToolPolicyRequest } from "../types.ts";
import { shellPathTargets } from "./shell-paths.ts";
import { outsideWritePaths } from "./write-paths.ts";

export interface PathPolicyOptions {
  /** Roots writes may land in. Default: [cwd]. */
  writeRoots?: string[];
  /** Narrow writes under cwd to these globs (write-paths.ts). Other writeRoots and temp dirs are unaffected. */
  writePaths?: string[];
  /** Roots reads may touch, in addition to writeRoots + tmp dirs. */
  readRoots?: string[];
  /** Fired on every deny (for counters / event logs). */
  onDeny?: (req: ToolPolicyRequest, message: string) => void;
}

const READ_TOOLS: Record<string, string> = { read: "path", grep: "path", notebook_read: "path" };
const WRITE_TOOLS: Record<string, string> = { write: "path", edit: "path", notebook_edit: "path" };

function within(abs: string, root: string): boolean {
  const r = resolve(root);
  return abs === r || abs.startsWith(r.endsWith(sep) ? r : r + sep);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min((prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + 1, diag + cost);
      diag = tmp;
    }
  }
  return prev[b.length] ?? 0;
}

/** Root whose path differs from `abs` by a small typo in one segment, if any. */
export function nearestRoot(abs: string, roots: string[]): string | null {
  const parts = abs.split(sep);
  for (const root of roots) {
    const rparts = resolve(root).split(sep);
    if (parts.length < rparts.length) continue;
    let typos = 0;
    let ok = true;
    for (let i = 0; i < rparts.length; i++) {
      const a = parts[i] ?? "";
      const b = rparts[i] ?? "";
      if (a === b) continue;
      const d = levenshtein(a, b);
      if (d === 0 || d > 3) {
        ok = false;
        break;
      }
      typos += 1;
    }
    if (ok && typos === 1) return resolve(root);
  }
  return null;
}

function denyMessage(p: string, roots: string[], cwd: string): string {
  const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
  const hint = nearestRoot(abs, roots);
  const base = `path not allowed: ${p}. Allowed roots: ${roots.join(", ")}. Use a path relative to ${cwd}.`;
  return hint ? `${base} Did you mean ${hint}?` : base;
}

/** Paths a shell command reads (`cd`, read-only `git -C`) and writes (redirects, rm/mv/cp/…). */
export function bashPathTargets(command: string): { reads: string[]; writes: string[] } {
  return shellPathTargets(command);
}

export function createPathPolicy(cwd: string, opts: PathPolicyOptions = {}): ToolPolicy {
  const writeRoots = (opts.writeRoots ?? [cwd]).map((r) => resolve(cwd, r));
  const tmp = [tmpdir(), "/tmp", "/private/tmp", process.env.TMPDIR].filter(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  const readRoots = [...writeRoots, ...(opts.readRoots ?? []).map((r) => resolve(cwd, r)), ...tmp];

  const check = (p: string, roots: string[], req: ToolPolicyRequest): PolicyDecision => {
    if (p.startsWith("~")) p = p.replace(/^~/, process.env.HOME ?? "~");
    const abs = isAbsolute(p) ? resolve(p) : resolve(req.cwd, p);
    if (roots.some((r) => within(abs, r))) return { allow: true };
    const message = denyMessage(p, roots, req.cwd);
    opts.onDeny?.(req, message);
    return { allow: false, message };
  };

  const scoped = opts.writePaths ?? null;
  const otherRoots = writeRoots.filter((r) => r !== resolve(cwd));
  const checkWrite = (p: string, roots: string[], req: ToolPolicyRequest): PolicyDecision => {
    const d = check(p, roots, req);
    if (!d.allow || !scoped) return d;
    const expanded = p.startsWith("~") ? p.replace(/^~/, process.env.HOME ?? "~") : p;
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(req.cwd, expanded);
    if (otherRoots.some((r) => within(abs, r)) || !outsideWritePaths(abs, resolve(cwd), scoped)) return d;
    const message = scoped.length
      ? `write not allowed in this stage: ${p}. This stage may only write: ${scoped.join(", ")} (relative to ${cwd}). Change only those files; if the task needs another file, say so in submit_result.`
      : `write not allowed in this stage: ${p}. This stage is read-only under ${cwd}; report what you found in submit_result.`;
    opts.onDeny?.(req, message);
    return { allow: false, message };
  };

  return (req) => {
    const input = (req.input ?? {}) as Record<string, unknown>;
    const readKey = READ_TOOLS[req.name];
    const writeKey = WRITE_TOOLS[req.name];
    if (readKey && typeof input[readKey] === "string") {
      return check(input[readKey] as string, readRoots, req);
    }
    if (writeKey && typeof input[writeKey] === "string") {
      return checkWrite(input[writeKey] as string, writeRoots, req);
    }
    if (req.name === "bash" && typeof input.command === "string") {
      const { reads, writes } = shellPathTargets(input.command, req.cwd);
      for (const p of reads) {
        const d = check(p, readRoots, req);
        if (!d.allow) return d;
      }
      for (const p of writes) {
        if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(p)) continue;
        const d = checkWrite(p, writeRoots.concat(tmp), req);
        if (!d.allow) return d;
      }
    }
    return { allow: true };
  };
}
