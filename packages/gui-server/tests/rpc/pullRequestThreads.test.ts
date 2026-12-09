import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import {
  normalizePullRequestReference,
  pullRequestBranchName,
  pullRequestThreadHandlers,
} from "../../src/rpc/handlers/pullRequestThreads.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const sh = async (cwd: string, ...args: string[]) => {
  const result = await git(cwd, args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

// An "origin" that publishes refs/pull/7/head and the head branch, and a clone of it.
const base = realpathSync(mkdtempSync(join(tmpdir(), "prt-")));
const origin = join(base, "origin");
await git(base, ["init", "-q", "-b", "main", origin]);
await sh(origin, "config", "user.email", "t@example.com");
await sh(origin, "config", "user.name", "T");
writeFileSync(join(origin, "a.txt"), "one\n");
await sh(origin, "add", ".");
await sh(origin, "commit", "-qm", "init");
await sh(origin, "switch", "-qc", "feat/greet");
writeFileSync(join(origin, "a.txt"), "two\n");
await sh(origin, "commit", "-qam", "greet");
const head = await sh(origin, "rev-parse", "HEAD");
await sh(origin, "update-ref", "refs/pull/7/head", head);
await sh(origin, "switch", "-q", "main");
const clone = join(base, "clone");
await git(base, ["clone", "-q", origin, clone]);
await sh(clone, "config", "user.email", "t@example.com");
await sh(clone, "config", "user.name", "T");

const PR = {
  number: 7,
  title: "Greet",
  url: "https://github.com/octo/demo/pull/7",
  baseRefName: "main",
  headRefName: "feat/greet",
  headRefOid: head,
  state: "OPEN",
  isCrossRepository: false,
  headRepositoryOwner: { login: "octo" },
};
const views: string[][] = [];
const fakeGh = async (_cwd: string, args: readonly string[]) => {
  views.push([...args]);
  if (args[0] === "pr" && args[1] === "view") {
    return args[2] === "404"
      ? { code: 1, stdout: "", stderr: "no pull requests found" }
      : { code: 0, stdout: JSON.stringify(PR), stderr: "" };
  }
  return { code: 1, stdout: "", stderr: "unexpected" };
};

const worktreesRoot = join(base, "worktrees");
const info = { environmentId: "env-prt", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: pullRequestThreadHandlers({ worktreesRoot, gh: fakeGh }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("threads on pull requests", () => {
  test("resolve names the pull request and normalizes references", async () => {
    const result: any = await call.value((c) => c("git.resolvePullRequest", { cwd: clone, reference: "#7" }));
    expect(result.pullRequest).toEqual({
      number: 7,
      title: "Greet",
      url: PR.url,
      baseBranch: "main",
      headBranch: "feat/greet",
      state: "open",
    });
    expect(views.at(-1)![2]).toBe("7");
    const missing: any = await call.value((c) => c("git.resolvePullRequest", { cwd: clone, reference: "404" })).catch((e) => e);
    expect(missing._tag).toBe("GitManagerError");
  });

  test("worktree mode checks the head out in a worktree and reuses it", async () => {
    const first: any = await call.value((c) =>
      c("git.preparePullRequestThread", { cwd: clone, reference: "7", mode: "worktree" }),
    );
    expect(first.branch).toBe("feat/greet");
    expect(first.isOnPullRequestHead).toBe(true);
    expect(first.worktreePath.startsWith(worktreesRoot)).toBe(true);
    expect(readFileSync(join(first.worktreePath, "a.txt"), "utf8")).toBe("two\n");
    expect(await sh(first.worktreePath, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feat/greet");
    const again: any = await call.value((c) =>
      c("git.preparePullRequestThread", { cwd: clone, reference: PR.url, mode: "worktree" }),
    );
    expect(again.worktreePath).toBe(first.worktreePath);
    // The project checkout itself stays on main.
    expect(await sh(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  test("local mode refuses tracked edits, then switches the project checkout", async () => {
    const other = join(base, "clone2");
    await git(base, ["clone", "-q", origin, other]);
    writeFileSync(join(other, "a.txt"), "dirty\n");
    const refused: any = await call
      .value((c) => c("git.preparePullRequestThread", { cwd: other, reference: "7", mode: "local" }))
      .catch((e) => e);
    expect(refused._tag).toBe("GitManagerError");
    await sh(other, "checkout", "--", "a.txt");
    const local: any = await call.value((c) =>
      c("git.preparePullRequestThread", { cwd: other, reference: "7", mode: "local" }),
    );
    expect(local).toMatchObject({ branch: "feat/greet", worktreePath: null, isOnPullRequestHead: true });
    expect(await sh(other, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(other, "a.txt"))).toBe(true);
  });

  test("helpers", () => {
    expect(normalizePullRequestReference("https://github.com/o/r/pull/12/files")).toBe("https://github.com/o/r/pull/12");
    expect(normalizePullRequestReference(" feat/x ")).toBe("feat/x");
    const fork = { number: 3, headRefName: "main", isCrossRepository: true, headRepositoryOwner: { login: "bob" } };
    expect(pullRequestBranchName(fork, new Set())).toBe("bob/main");
    expect(pullRequestBranchName(fork, new Set(["bob/main"]))).toBe("pr-3/main");
  });
});
