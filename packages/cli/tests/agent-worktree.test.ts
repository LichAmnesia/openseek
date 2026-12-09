import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agent/store.ts";
import {
  closeWorktree,
  continueBlocker,
  createWorktree,
  unharvested,
  WORKTREE_CLOSED_EVENT,
  WORKTREE_EVENT,
  worktreeDiff,
  worktreeOf,
} from "../src/agent/worktree.ts";

function repo(): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "wt-repo-"));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, ...a]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, ".gitignore"), "out/\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { dir, env: { OPENSEEK_WORKTREES: mkdtempSync(join(tmpdir(), "wt-root-")) } };
}
const g = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);

describe("agent worktrees", () => {
  test("create: own branch at the base, refuses a bad name, an existing branch or a non-repo", () => {
    const { dir, env } = repo();
    const w = createWorktree(dir, "fix-a", "HEAD", env);
    expect(w.branch).toBe("agent/fix-a");
    expect(existsSync(join(w.path, "a.txt"))).toBe(true);
    expect(w.path.startsWith(env.OPENSEEK_WORKTREES as string)).toBe(true);
    expect(() => createWorktree(dir, "fix-a", "HEAD", env)).toThrow(/already exists/);
    expect(() => createWorktree(dir, "Bad Name", "HEAD", env)).toThrow(/lowercase/);
    expect(() => createWorktree(dir, "x", "nope", env)).toThrow(/not a commit/);
    expect(() => createWorktree(mkdtempSync(join(tmpdir(), "plain-")), "x", "HEAD", env)).toThrow(
      /not in a git repository/,
    );
  });

  test("diff shows edits, agent commits and untracked text files vs the base", () => {
    const { dir, env } = repo();
    const w = createWorktree(dir, "d1", "HEAD", env);
    writeFileSync(join(w.path, "a.txt"), "two\n");
    g(w.path, "commit", "-qam", "agent commit");
    writeFileSync(join(w.path, "new.md"), "hello new\n");
    mkdirSync(join(w.path, "node_modules"));
    writeFileSync(join(w.path, "node_modules", "junk.js"), "x");
    const d = worktreeDiff(w);
    expect(d).toContain("+two");
    expect(d).toContain("=== untracked: new.md");
    expect(d).toContain("hello new");
    expect(d).not.toContain("junk.js");
    expect(worktreeDiff(w, true)).not.toContain("hello new");
  });

  test("close refuses unharvested (incl. gitignored) output unless forced; branch kept unless merged", () => {
    const { dir, env } = repo();
    const w = createWorktree(dir, "c1", "HEAD", env);
    mkdirSync(join(w.path, "out"));
    writeFileSync(join(w.path, "out", "build.bin"), "x");
    expect(unharvested(w).ignored).toEqual(["out"]);
    expect(() => closeWorktree(w)).toThrow(/gitignored/);
    // committed agent work: worktree clean, branch unmerged
    Bun.spawnSync(["rm", "-rf", join(w.path, "out")]);
    writeFileSync(join(w.path, "a.txt"), "agent\n");
    g(w.path, "commit", "-qam", "agent");
    const r = closeWorktree(w, { deleteBranch: true });
    expect(r.worktreeRemoved).toBe(true);
    expect(r.branchDeleted).toBe(false);
    expect(r.keptBranch).toContain("1 commit(s) not merged");
    expect(g(dir, "show-ref", "--verify", "--quiet", "refs/heads/agent/c1").exitCode).toBe(0);
    // after merging, deletion is allowed
    g(dir, "merge", "-q", "--ff-only", "agent/c1");
    expect(closeWorktree(w, { deleteBranch: true }).branchDeleted).toBe(true);
  });

  test("--force discards dirty output; --drop-unmerged deletes unmerged commits; an untouched branch goes freely", () => {
    const { dir, env } = repo();
    const w = createWorktree(dir, "f1", "HEAD", env);
    writeFileSync(join(w.path, "a.txt"), "dirty\n");
    expect(() => closeWorktree(w, { deleteBranch: true })).toThrow(/unharvested/);
    expect(closeWorktree(w, { force: true, deleteBranch: true }).branchDeleted).toBe(true); // no commits of its own
    const w2 = createWorktree(dir, "f2", "HEAD", env);
    writeFileSync(join(w2.path, "a.txt"), "x\n");
    g(w2.path, "commit", "-qam", "agent");
    expect(closeWorktree(w2, { deleteBranch: true, dropUnmerged: true }).branchDeleted).toBe(true);
  });
});

describe("worktree review fixes", () => {
  test("untracked output is seen even with status.showUntrackedFiles=no", () => {
    const { dir, env } = repo();
    g(dir, "config", "status.showUntrackedFiles", "no");
    const w = createWorktree(dir, "u1", "HEAD", env);
    writeFileSync(join(w.path, "new.ts"), "work");
    expect(unharvested(w).dirty).toEqual(["new.ts"]);
    expect(() => closeWorktree(w)).toThrow(/unharvested/);
    expect(worktreeDiff(w, true)).toContain("new.ts");
  });

  test("a git status that fails refuses the close unless forced", () => {
    const { dir, env } = repo();
    const w = createWorktree(dir, "s1", "HEAD", env);
    writeFileSync(join(w.path, "work.ts"), "work");
    const gitdir = Bun.spawnSync(["git", "-C", w.path, "rev-parse", "--git-dir"])
      .stdout.toString()
      .trim();
    writeFileSync(join(gitdir, "index"), "garbage");
    expect(() => closeWorktree(w)).toThrow(/cannot read the worktree's git status/);
    expect(existsSync(join(w.path, "work.ts"))).toBe(true);
    expect(closeWorktree(w, { force: true }).worktreeRemoved).toBe(true);
  });

  test("an edit to a TRACKED file under node_modules/ is work, not a cache", () => {
    const { dir, env } = repo();
    mkdirSync(join(dir, "nm", "node_modules"), { recursive: true });
    writeFileSync(join(dir, "nm", "node_modules", "patched.js"), "a");
    g(dir, "add", "-f", "nm");
    g(dir, "commit", "-qm", "vendored");
    const w = createWorktree(dir, "n1", "HEAD", env);
    writeFileSync(join(w.path, "nm", "node_modules", "patched.js"), "b");
    expect(unharvested(w).dirty).toEqual(["nm/node_modules/patched.js"]);
  });

  test("--cwd in a subdirectory is remembered; a branch-only re-close only deletes the branch it recorded", () => {
    const { dir, env } = repo();
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg", "x.ts"), "x");
    g(dir, "add", ".");
    g(dir, "commit", "-qm", "pkg");
    const w = createWorktree(join(dir, "pkg"), "b1", "HEAD", env);
    expect(w.sub).toBe("pkg");
    writeFileSync(join(w.path, "pkg", "x.ts"), "y");
    g(w.path, "commit", "-qam", "agent");
    const first = closeWorktree(w, { deleteBranch: true });
    expect(first.keptBranch).toBeDefined();
    const tip = first.branchSha as string;
    expect(tip).toMatch(/^[0-9a-f]{40}$/);
    // the branch moves (someone reused the name): the recorded tip no longer matches → refuse
    g(dir, "branch", "-f", "agent/b1", "main");
    expect(() =>
      closeWorktree(w, { deleteBranch: true, dropUnmerged: true, branchOnly: tip }),
    ).toThrow(/has moved/);
    g(dir, "branch", "-f", "agent/b1", tip);
    expect(
      closeWorktree(w, { deleteBranch: true, dropUnmerged: true, branchOnly: tip }).branchDeleted,
    ).toBe(true);
  });

  test("a run whose worktree was closed, or whose cwd is gone, cannot be continued", () => {
    const store = new AgentStore(":memory:");
    const { dir, env } = repo();
    const w = createWorktree(dir, "k1", "HEAD", env);
    const run = store.createRun({ cwd: w.path, prompt: "x", name: "k1", provider: "claude" });
    store.appendEvent(run.id, WORKTREE_EVENT, { ...w });
    const row = () => store.getRun(run.id) as NonNullable<ReturnType<typeof store.getRun>>;
    expect(worktreeOf(store, run.id)?.path).toBe(w.path);
    expect(continueBlocker(store, row())).toBeNull();
    store.appendEvent(run.id, WORKTREE_CLOSED_EVENT, { worktreeRemoved: true });
    expect(worktreeOf(store, run.id)).toBeNull();
    expect(continueBlocker(store, row())).toContain("worktree was closed");
    const other = store.createRun({ cwd: join(dir, "nope"), prompt: "x" });
    expect(
      continueBlocker(
        store,
        store.getRun(other.id) as NonNullable<ReturnType<typeof store.getRun>>,
      ),
    ).toContain("no longer exists");
  });
});
