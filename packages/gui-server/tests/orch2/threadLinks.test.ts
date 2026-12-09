import { describe, expect, test } from "bun:test";

import { applyLinkCommand } from "../../src/orch2/threadLinks.ts";
import type { ThreadDoc } from "../../src/orch2/store.ts";

const doc = (): ThreadDoc => ({
  id: "t",
  projectId: "p",
  title: "T",
  providerInstanceId: "openseek",
  modelSelection: { instanceId: "openseek", model: "default" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "feat/x",
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
  archivedAt: null,
  deletedAt: null,
  pinnedAt: null,
  lastVisitedAt: null,
  runs: [],
  items: [],
});
const NOW = "2026-12-08T01:00:00.000Z";
const pr = { host: "GitHub.com", repository: "Acme/App", number: 7 };

describe("thread links", () => {
  test("a pull request links once, syncs its snapshot and unlinks", () => {
    const thread = doc();
    const link = { type: "thread.pull-request.link", ...pr, url: "https://github.com/acme/app/pull/7", source: "manual" };
    expect(applyLinkCommand(thread, link, NOW)).toEqual({ changed: true, touched: true });
    expect(applyLinkCommand(thread, link, NOW)).toEqual({ changed: false, touched: false });
    expect(thread.pullRequests).toEqual([
      { host: "github.com", repository: "acme/app", number: 7, linkedAt: NOW, snapshot: null, stack: null, url: link.url, source: "manual" },
    ]);
    const snapshot = { state: "open", title: "Add x", headBranch: "feat/x", baseBranch: "main", isDraft: false, updatedAt: null, syncedAt: NOW };
    applyLinkCommand(thread, { type: "thread.pull-request-link.sync", ...pr, snapshot, stack: null }, NOW);
    expect(thread.pullRequests![0]!.snapshot).toEqual(snapshot);
    expect(applyLinkCommand(thread, { type: "thread.pull-request.watch", ...pr, watching: true }, NOW)).toHaveProperty("error");
    applyLinkCommand(thread, { type: "thread.pull-request.unlink", ...pr }, NOW);
    expect(thread.pullRequests).toEqual([]);
  });

  test("unlinking the branch's own pull request leaves a tombstone", () => {
    const thread = doc();
    thread.branchPullRequest = { projectId: "p", repository: "acme/app", number: 7, url: "https://github.com/acme/app/pull/7" };
    applyLinkCommand(thread, { type: "thread.pull-request.link", ...pr, url: "https://github.com/acme/app/pull/7", source: "agent" }, NOW);
    applyLinkCommand(thread, { type: "thread.pull-request.unlink", ...pr }, NOW);
    expect(thread.pullRequests!.map((link) => link.source)).toEqual(["stack-dismissed"]);
  });

  test("issues link by tracker key and unlink", () => {
    const thread = doc();
    const issue = {
      type: "thread.issue.link",
      tracker: "github",
      host: "GitHub.com",
      scope: "acme/app",
      key: "12",
      projectId: "p",
      url: "https://github.com/acme/app/issues/12",
      displayKey: "#12",
      title: "Crash",
      source: "manual",
    };
    applyLinkCommand(thread, issue, NOW);
    expect(applyLinkCommand(thread, { ...issue, host: "github.com" }, NOW)).toEqual({ changed: false, touched: false });
    expect(thread.issues).toHaveLength(1);
    applyLinkCommand(thread, { type: "thread.issue.unlink", tracker: "github", host: "github.com", scope: "ACME/app", key: "12" }, NOW);
    expect(thread.issues).toEqual([]);
  });
});
