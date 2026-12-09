// Turn checkpoints: a snapshot of the thread's folder at each run's end (and a baseline before
// the first), kept as commits under refs/openseek/checkpoints so `git gc` leaves them alone.
// Snapshots go through a throwaway index, so the user's own index and HEAD are untouched.
// Turn diffs are the diff between two snapshots; the changed-files card reads the numstat.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git } from "../rpc/handlers/vcs.ts";

export interface CheckpointFile {
  readonly path: string;
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface Checkpointer {
  /** Snapshot `cwd`; null when it is not a git repository. */
  capture(cwd: string, refName: string): Promise<string | null>;
  /** Files changed between two snapshots. */
  files(cwd: string, from: string, to: string): Promise<CheckpointFile[]>;
  /** The unified diff between two snapshots. */
  diff(cwd: string, from: string, to: string, ignoreWhitespace?: boolean): Promise<string>;
  /** Puts the checkout's files back as the snapshot has them; ignored files stay. */
  restore?(cwd: string, ref: string): Promise<void>;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "OpenSeek",
  GIT_AUTHOR_EMAIL: "checkpoints@openseek.local",
  GIT_COMMITTER_NAME: "OpenSeek",
  GIT_COMMITTER_EMAIL: "checkpoints@openseek.local",
};

async function gitEnv(cwd: string, args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

export class GitCheckpointer implements Checkpointer {
  async capture(cwd: string, refName: string): Promise<string | null> {
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) return null;
    const root = top.stdout.trim();
    const index = join(mkdtempSync(join(tmpdir(), "openseek-ckpt-")), "index");
    const env = { GIT_INDEX_FILE: index, ...IDENTITY };
    const head = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.code === 0) await gitEnv(root, ["read-tree", "HEAD"], env);
    await gitEnv(root, ["add", "-A", "--", "."], env);
    const tree = await gitEnv(root, ["write-tree"], env);
    const commit = await gitEnv(
      root,
      ["commit-tree", tree, ...(head.code === 0 ? ["-p", head.stdout.trim()] : []), "-m", "openseek checkpoint"],
      env,
    );
    await gitEnv(root, ["update-ref", refName, commit], {});
    return commit;
  }

  async files(cwd: string, from: string, to: string): Promise<CheckpointFile[]> {
    const result = await git(cwd, ["diff", "--numstat", "-z", "--no-renames", from, to]);
    if (result.code !== 0) return [];
    const files: CheckpointFile[] = [];
    for (const entry of result.stdout.split("\u0000")) {
      if (!entry) continue;
      const [added = "0", deleted = "0", ...rest] = entry.split("\t");
      const path = rest.join("\t");
      if (!path) continue;
      files.push({
        path,
        kind: "modified",
        additions: Number.parseInt(added, 10) || 0,
        deletions: Number.parseInt(deleted, 10) || 0,
      });
    }
    return files;
  }

  async diff(cwd: string, from: string, to: string, ignoreWhitespace = false): Promise<string> {
    const result = await git(cwd, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-M",
      ...(ignoreWhitespace ? ["-w"] : []),
      from,
      to,
    ]);
    return result.code === 0 ? result.stdout : "";
  }

  async restore(cwd: string, ref: string): Promise<void> {
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) throw new Error(`${cwd} is not a git checkout.`);
    const root = top.stdout.trim();
    // A throwaway index holding the snapshot: the user's own index and HEAD stay as they are.
    const env = { GIT_INDEX_FILE: join(mkdtempSync(join(tmpdir(), "openseek-restore-")), "index") };
    await gitEnv(root, ["read-tree", ref], env);
    const added = await gitEnv(root, ["ls-files", "--others", "--exclude-standard", "-z"], env);
    for (const path of added.split("\u0000")) {
      if (path) rmSync(join(root, path), { force: true });
    }
    await gitEnv(root, ["checkout-index", "-a", "-f"], env);
  }
}
