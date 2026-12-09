import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { reviewHandlers } from "../../src/rpc/handlers/review.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const repo = mkdtempSync(join(tmpdir(), "review-"));
const sh = async (args: string[]) => {
  const result = await git(repo, args);
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
};
await sh(["init", "-q", "-b", "main"]);
await sh(["config", "user.email", "t@example.com"]);
await sh(["config", "user.name", "T"]);
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
writeFileSync(join(repo, "gone.txt"), "bye\n");
await sh(["add", "."]);
await sh(["commit", "-q", "-m", "init"]);
await sh(["switch", "-q", "-c", "feature"]);
writeFileSync(join(repo, "b.txt"), "branch file\n");
await sh(["add", "."]);
await sh(["commit", "-q", "-m", "add b"]);
// Uncommitted: one edit, one delete, one untracked file.
writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n");
await sh(["rm", "-q", "gone.txt"]);
writeFileSync(join(repo, "new.txt"), "fresh\n");

const info = { environmentId: "env-review", label: "T", serverVersion: "0.1.14", cwd: repo };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: reviewHandlers() });
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("review", () => {
  test("the preview has an Uncommitted source and a branch-range source vs main", async () => {
    const result: any = await call.value((c) => c("review.getDiffPreview", { cwd: repo }));
    const [dirty, branch] = result.sources;
    expect(dirty).toMatchObject({ id: "working-tree", kind: "working-tree", title: "Uncommitted", baseRef: "HEAD", headRef: null });
    expect(dirty.files).toEqual([
      { path: "a.txt", previousPath: null, changeType: "change", additions: 2, deletions: 1 },
      { path: "gone.txt", previousPath: null, changeType: "deleted", additions: 0, deletions: 1 },
      { path: "new.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
    ]);
    expect(dirty.diff).toContain("+fresh");
    expect(dirty.diff).toContain("+TWO");
    expect(branch).toMatchObject({ kind: "branch-range", title: "Changes vs main", baseRef: "main", headRef: "feature" });
    expect(branch.files.map((f: any) => f.path)).toEqual(["a.txt", "b.txt", "gone.txt", "new.txt"]);
  });

  test("metadataOnly defers patches; a file filter narrows the diff", async () => {
    const meta: any = await call.value((c) => c("review.getDiffPreview", { cwd: repo, metadataOnly: true, sourceKind: "working-tree" }));
    expect(meta.sources.length).toBe(1);
    expect(meta.sources[0].diff).toBe("");
    expect(meta.sources[0].patchesDeferred).toBe(true);
    const one: any = await call.value((c) =>
      c("review.getDiffPreview", {
        cwd: repo,
        sourceKind: "working-tree",
        file: { path: "a.txt", previousPath: null, sourceKind: "working-tree" },
      }),
    );
    expect(one.sources[0].files.map((f: any) => f.path)).toEqual(["a.txt"]);
    expect(one.sources[0].diff).not.toContain("fresh");
  });

  test("file contents come from the base revision and the working tree", async () => {
    const changed: any = await call.value((c) =>
      c("review.getDiffFileContents", {
        cwd: repo,
        sourceKind: "working-tree",
        changeType: "change",
        baseRef: "HEAD",
        headRef: null,
        oldPath: "a.txt",
        newPath: "a.txt",
      }),
    );
    expect(changed).toEqual({ oldContents: "one\ntwo\n", newContents: "one\nTWO\nthree\n" });
    const branchNew: any = await call.value((c) =>
      c("review.getDiffFileContents", {
        cwd: repo,
        sourceKind: "branch-range",
        changeType: "new",
        baseRef: "main",
        headRef: "feature",
        oldPath: "b.txt",
        newPath: "b.txt",
      }),
    );
    expect(branchNew).toEqual({ oldContents: "", newContents: "branch file\n" });
  });

  test("branch commits list what the branch added, and a commit source shows its patch", async () => {
    const commits: any = await call.value((c) => c("review.getBranchCommits", { cwd: repo }));
    expect(commits.commits.map((c: any) => c.subject)).toEqual(["add b"]);
    const sha = commits.commits[0].sha;
    const preview: any = await call.value((c) => c("review.getDiffPreview", { cwd: repo, commitSha: sha }));
    expect(preview.sources[0]).toMatchObject({ kind: "commit", title: "add b", headRef: sha });
    expect(preview.sources[0].diff).toContain("+branch file");
  });
});
