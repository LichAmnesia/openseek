import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { git, vcsHandlers } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "vcs-"));
const repo = join(root, "repo");
const plain = join(root, "plain");
mkdirSync(repo);
mkdirSync(plain);
const sh = async (args: string[]) => {
  const result = await git(repo, args);
  if (result.code !== 0) throw new Error(result.stderr);
};
await sh(["init", "-b", "main"]);
await sh(["config", "user.email", "t@example.com"]);
await sh(["config", "user.name", "T"]);
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
await sh(["add", "."]);
await sh(["commit", "-m", "init"]);

const info = { environmentId: "env-vcs", label: "T", serverVersion: "0.1.14", cwd: root };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: vcsHandlers({ pollMs: 200, worktreeRoot: join(root, "worktrees") }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("vcs", () => {
  test("status snapshot reports branch, default ref and working-tree changes", async () => {
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(repo, "new.txt"), "x\ny\n");
    const [first]: any = await call.value((c) =>
      c("subscribeVcsStatus", { cwd: repo }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(first._tag).toBe("snapshot");
    expect(first.local.isRepo).toBe(true);
    expect(first.local.refName).toBe("main");
    expect(first.local.isDefaultRef).toBe(true);
    expect(first.local.hasWorkingTreeChanges).toBe(true);
    expect(first.local.workingTree.files).toEqual([
      { path: "a.txt", insertions: 1, deletions: 0 },
      { path: "new.txt", insertions: 2, deletions: 0 },
    ]);
    expect(first.remote).toEqual({ hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null });
  });

  test("a folder outside git reports isRepo false", async () => {
    const [first]: any = await call.value((c) =>
      c("subscribeVcsStatus", { cwd: plain }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(first.local.isRepo).toBe(false);
    const refs: any = await call.value((c) => c("vcs.listRefs", { cwd: plain }));
    expect(refs.isRepo).toBe(false);
  });

  test("createRef + switchRef move the branch, and the branch stream follows", async () => {
    const branches: any = await call.value((c) =>
      Effect.gen(function* () {
        const fiber = yield* c("subscribeVcsBranch", { cwd: repo }).pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.map(Array.from),
          Effect.forkChild,
        );
        yield* Effect.sleep("100 millis");
        const created: any = yield* c("vcs.createRef", { cwd: repo, refName: "feature/x", switchRef: true });
        expect(created.refName).toBe("feature/x");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(branches.map((b: any) => b.refName)).toEqual(["main", "feature/x"]);
    const refs: any = await call.value((c) => c("vcs.listRefs", { cwd: repo }));
    expect(refs.refs[0]).toMatchObject({ name: "feature/x", current: true });
    expect(refs.refs.find((r: any) => r.name === "main").isDefault).toBe(true);
    const filtered: any = await call.value((c) => c("vcs.listRefs", { cwd: repo, query: "MAI" }));
    expect(filtered.refs.map((r: any) => r.name)).toEqual(["main"]);
    const switched: any = await call.value((c) => c("vcs.switchRef", { cwd: repo, refName: "main" }));
    expect(switched.refName).toBe("main");
  });

  test("switching to a missing ref fails with a typed git error", async () => {
    const exit = await call.run((c) => c("vcs.switchRef", { cwd: repo, refName: "nope" }));
    expect(JSON.stringify(exit)).toContain("GitCommandError");
  });

  test("worktrees are created in the managed folder and listed on their branch", async () => {
    const created: any = await call.value((c) =>
      c("vcs.createWorktree", { cwd: repo, refName: "main", newRefName: "wt-1", path: null }),
    );
    expect(created.worktree.path).toBe(join(realpathSync(root), "worktrees", "repo", "wt-1"));
    const refs: any = await call.value((c) => c("vcs.listRefs", { cwd: repo, refKind: "local" }));
    expect(refs.refs.find((r: any) => r.name === "wt-1").worktreePath).toBe(created.worktree.path);
    await call.value((c) => c("vcs.removeWorktree", { cwd: repo, path: created.worktree.path, force: true }));
  });
});

describe("git", () => {
  test("a folder deleted under a thread fails like git, without throwing", async () => {
    const result = await git(join(root, "gone"), ["status"]);
    expect(result.code).toBe(128);
    expect(result.stderr).toContain("cannot run git");
  });
});
