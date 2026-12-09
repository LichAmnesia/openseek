import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { storageCleanupHandlers, type CleanupThread } from "../../src/rpc/handlers/storageCleanup.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const sh = async (cwd: string, ...args: string[]) => {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

const base = realpathSync(mkdtempSync(join(tmpdir(), "cleanup-")));
const origin = join(base, "origin");
await git(base, ["init", "-q", "--bare", "-b", "main", origin]);
const repo = join(base, "repo");
await git(base, ["clone", "-q", origin, repo]);
await sh(repo, "config", "user.email", "t@example.com");
await sh(repo, "config", "user.name", "T");
writeFileSync(join(repo, "a.txt"), "a\n");
await sh(repo, "add", ".");
await sh(repo, "commit", "-qm", "init");
await sh(repo, "push", "-q", "origin", "main");
const root = join(base, "worktrees");
const add = async (name: string) => {
  const path = join(root, name);
  await sh(repo, "worktree", "add", "-q", "-b", name, path, "main");
  return path;
};
const clean = await add("clean");
const dirty = await add("dirty");
writeFileSync(join(dirty, "notes.txt"), "wip\n");
const ahead = await add("ahead");
writeFileSync(join(ahead, "b.txt"), "b\n");
await sh(ahead, "add", ".");
await sh(ahead, "commit", "-qm", "local only");
const fresh = await add("fresh");
const outside = mkdtempSync(join(tmpdir(), "cleanup-outside-"));

const old = "2026-11-01T00:00:00.000Z";
const thread = (id: string, worktreePath: string, extra: Partial<CleanupThread> = {}): CleanupThread => ({
  id,
  title: id,
  worktreePath,
  workspaceRoot: repo,
  updatedAt: old,
  archivedAt: null,
  deletedAt: null,
  ...extra,
});
const threads = [
  thread("t-clean", clean),
  thread("t-dirty", dirty),
  thread("t-ahead", ahead),
  thread("t-fresh", fresh, { updatedAt: "2026-12-07T00:00:00.000Z" }),
  thread("t-outside", outside),
];
const info = { environmentId: "env-clean", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: storageCleanupHandlers({
    worktreesRoot: root,
    threads: () => threads,
    rules: () => ({ worktreeKeepWhen: "uncommitted-changes", worktreeAfterDays: 14 }),
    now: () => Date.parse("2026-12-07T12:00:00.000Z"),
  }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("storage cleanup", () => {
  test("removes idle clean worktrees and keeps any with work left", async () => {
    const report: any = await call.value((c) => c("server.runStorageCleanup", {}));
    const byThread = Object.fromEntries(report.entries.map((e: any) => [e.threadId, e]));
    expect(byThread["t-clean"].outcome).toBe("removed");
    expect(byThread["t-dirty"]).toMatchObject({ outcome: "kept", reason: "It has local files that are not committed." });
    expect(byThread["t-ahead"]).toMatchObject({ outcome: "kept", reason: "It has commits no remote branch holds." });
    expect(byThread["t-fresh"]).toBeUndefined();
    expect(byThread["t-outside"]).toBeUndefined();
    expect(report.counts).toEqual({ removed: 1, kept: 2, failed: 0 });
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    // The branch stays.
    expect(await sh(repo, "branch", "--list", "clean")).toContain("clean");
  });
});
