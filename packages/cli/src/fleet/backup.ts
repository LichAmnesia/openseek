// Backup ref (FLEET.md §6.2): after a batch closes, snapshot the whole work
// tree (tracked + untracked, .gitignore respected) onto a ref such as
// refs/heads/fleet-backup — WITHOUT touching HEAD, the index or the work tree.
// A temp index seeded from the real one (stat cache, read-only copy) keeps
// `git add -A` incremental. OB314 lost 96 uncommitted tools to one `trash`;
// with this, every accepted batch is recoverable with `git checkout <ref> -- <path>`.

import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export async function git(args: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["git", ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out.trim(), err: err.trim() };
}

export async function must(args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const r = await git(args, cwd, env);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.err || r.out}`);
  return r.out;
}

/** Run `fn` with env pointing git at a throwaway index seeded from the real one; HEAD / index / work tree stay untouched. */
export async function withTempIndex<T>(top: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "fleet-backup-"));
  try {
    const index = join(dir, "index");
    let realIndex = await must(["rev-parse", "--git-path", "index"], top);
    if (!isAbsolute(realIndex)) realIndex = join(top, realIndex);
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, index);
      // Keep the mtime: git re-hashes entries as racily clean by comparing it with theirs. A copy dated now
      // would hide a same-size edit made in the second of the last `git add` from this snapshot.
      const st = statSync(realIndex);
      utimesSync(index, st.atime, st.mtime);
    }
    return await fn({
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "openseek fleet",
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "fleet@openseek.local",
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "openseek fleet",
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "fleet@openseek.local",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function backupSnapshot(cwd: string, ref: string, message: string): Promise<string> {
  const top = await must(["rev-parse", "--show-toplevel"], cwd);
  return withTempIndex(top, async (env) => {
    const prev = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`], top);
    const head = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], top);
    const parent = prev.code === 0 ? prev.out : head.code === 0 ? head.out : "";
    await must(["add", "-A", "--", "."], top, env);
    const tree = await must(["write-tree"], top, env);
    if (parent) {
      const parentTree = await must(["rev-parse", `${parent}^{tree}`], top);
      if (parentTree === tree && prev.code === 0) return parent; // nothing new since the last snapshot
    }
    const commit = await must(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], top, env);
    // Compare-and-swap: never clobber a ref someone else moved meanwhile.
    await must(["update-ref", "-m", message, ref, commit, prev.code === 0 ? prev.out : ""], top);
    return commit;
  });
}
