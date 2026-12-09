import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorktreeSetupTracker } from "../../src/orch2/worktrees.ts";

const run = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });

test("a new worktree from a repository with no origin starts from the local branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-no-origin-"));
  const repo = join(dir, "repo");
  run(dir, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "init");

  const tracker = new WorktreeSetupTracker(join(dir, "worktrees"));
  const { worktreePath } = await tracker.create({
    threadId: "t1",
    workspaceRoot: repo,
    baseRef: "main",
    startFromOrigin: true,
  });
  expect(existsSync(join(worktreePath, "a.txt"))).toBe(true);
  expect(tracker.get("t1")?.stages.find((s) => s.id === "fetch")?.status).toBe("skipped");
});
