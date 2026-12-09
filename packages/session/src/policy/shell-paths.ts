// Path targets a shell command touches, from the parsed form (shell-parse.ts).
// Used by PathPolicy (where may it touch?) and CommandPolicy (rm-root).

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { basename, commandsOf, parseShell, type SimpleCommand } from "./shell-parse.ts";

const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

/** Commands where every non-flag argument is written / removed. */
const ALL_ARGS_WRITE = new Set(["rm", "rmdir", "mv", "mkdir", "touch", "truncate", "tee", "unlink", "shred"]);
/** Commands where only the last argument is the destination. */
const LAST_ARG_WRITE = new Set(["cp", "ln", "install", "rsync", "scp", "ditto"]);
/** First non-flag argument is a mode/owner, the rest are targets. */
const SKIP_FIRST_WRITE = new Set(["chmod", "chown", "chgrp"]);
const GIT_READ_ONLY = new Set([
  "log", "status", "diff", "show", "blame", "rev-parse", "ls-files", "ls-tree", "grep",
  "describe", "shortlog", "cat-file", "rev-list", "remote", "config", "branch", "tag", "fetch",
]);

export interface ShellTargets {
  reads: string[];
  writes: string[];
}

/** Expand `~`, `$HOME`, `${HOME}`; returns null for other unexpanded vars / substitutions. */
export function expandPath(p: string): string | null {
  let s = p;
  const home = process.env.HOME ?? homedir();
  if (s === "~" || s.startsWith("~/")) s = home + s.slice(1);
  s = s.replace(/^\$\{HOME\}|^\$HOME(?![A-Za-z0-9_])/, home);
  if (s.includes("$") || s.includes("`")) return null;
  return s;
}

/** Strip a trailing glob: `/tmp/*.log` → `/tmp/`, `*` → `` (the directory itself). */
export function globPrefix(p: string): string {
  const k = p.search(/[*?[]/);
  if (k < 0) return p;
  const head = p.slice(0, k);
  const slash = head.lastIndexOf("/");
  return slash >= 0 ? head.slice(0, slash + 1) : "";
}

function nonFlags(argv: string[]): string[] {
  const out: string[] = [];
  let endOpts = false;
  for (const a of argv) {
    if (!endOpts && a === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && a.startsWith("-") && a !== "-") continue;
    out.push(a);
  }
  return out;
}

/** Index of the git subcommand after global options (`-C x`, `-c k=v`, `--git-dir=…`). */
export function gitSub(argv: string[]): { sub: string; at: number; dirs: string[] } {
  const dirs: string[] = [];
  let k = 1;
  while (k < argv.length) {
    const a = argv[k] as string;
    if (a === "-C") {
      dirs.push(argv[k + 1] ?? "");
      k += 2;
    } else if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      if (a !== "-c") dirs.push(argv[k + 1] ?? "");
      k += 2;
    } else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) {
      dirs.push(a.slice(a.indexOf("=") + 1));
      k++;
    } else if (a.startsWith("-")) {
      k++;
    } else break;
  }
  return { sub: argv[k] ?? "", at: k, dirs };
}

function writesOf(cmd: SimpleCommand): { reads: string[]; writes: string[] } {
  const reads: string[] = [];
  const writes: string[] = [];
  const argv = cmd.argv;
  const head = basename(argv[0] ?? "");
  const rest = argv.slice(1);
  if (head === "cd" || head === "pushd") {
    const t = nonFlags(rest)[0];
    if (t && t !== "-") reads.push(t);
  } else if (ALL_ARGS_WRITE.has(head)) {
    writes.push(...nonFlags(rest));
  } else if (LAST_ARG_WRITE.has(head)) {
    const nf = nonFlags(rest);
    const t = rest.find((a, i) => (a === "-t" || a === "--target-directory") && rest[i + 1]);
    if (t) writes.push(rest[rest.indexOf(t) + 1] as string);
    else if (nf.length >= 2) writes.push(nf[nf.length - 1] as string);
  } else if (SKIP_FIRST_WRITE.has(head)) {
    writes.push(...nonFlags(rest).slice(1));
  } else if ((head === "sed" || head === "gsed" || head === "perl") && rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
    // The script (positional or `-e` value) is the first non-flag word; files follow.
    // BSD `sed -i '' …` adds an empty word — dropped below.
    writes.push(...nonFlags(rest).filter((a) => a !== "").slice(1));
  } else if (head === "dd") {
    for (const a of rest) if (a.startsWith("of=")) writes.push(a.slice(3));
  } else if (head === "tar" || head === "unzip") {
    const k = rest.findIndex((a) => a === "-C" || a === "-d" || a === "--directory");
    if (k >= 0 && rest[k + 1]) writes.push(rest[k + 1] as string);
  } else if (head === "git") {
    const { sub, dirs } = gitSub(argv);
    for (const d of dirs) (GIT_READ_ONLY.has(sub) ? reads : writes).push(d);
  }
  for (const r of cmd.redirects) {
    if (WRITE_REDIRECTS.has(r.op.replace(/^\d+/, "")) && !r.target.startsWith("&") && r.target !== "/dev/null") {
      writes.push(r.target);
    }
  }
  return { reads, writes };
}

/**
 * Paths a command reads (cd / git -C on read-only subcommands) and writes
 * (redirects, rm/mv/cp/…, sed -i, git -C). With `cwd`, relative targets are
 * resolved against a cwd that follows earlier `cd`s in the same command.
 * Targets with unexpanded variables are dropped (the sandbox covers them).
 */
export function shellPathTargets(command: string, cwd?: string): ShellTargets {
  const reads: string[] = [];
  const writes: string[] = [];
  let here = cwd;
  for (const cmd of commandsOf(parseShell(command))) {
    const t = writesOf(cmd);
    const fix = (p: string): string | null => {
      const e = expandPath(p);
      if (e === null) return null;
      if (!here) return e;
      return isAbsolute(e) ? e : resolve(here, e);
    };
    for (const p of t.reads) {
      const f = fix(p);
      if (f !== null) reads.push(f);
    }
    for (const p of t.writes) {
      const f = fix(p);
      if (f !== null) writes.push(f);
    }
    const head = basename(cmd.argv[0] ?? "");
    if (here && head === "cd") {
      const dest = t.reads[0];
      const f = dest ? fix(dest) : null;
      if (f) here = f;
    }
  }
  return { reads, writes };
}
