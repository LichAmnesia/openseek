import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { git, vcsHandlers } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "gitact-"));
const repo = join(root, "repo");
const remote = join(root, "remote.git");
mkdirSync(repo);
const sh = async (cwd: string, args: string[]) => {
  const result = await git(cwd, args);
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};
await sh(root, ["init", "-q", "--bare", remote]);
await sh(repo, ["init", "-q", "-b", "main"]);
await sh(repo, ["config", "user.email", "t@example.com"]);
await sh(repo, ["config", "user.name", "T"]);
writeFileSync(join(repo, "a.txt"), "one\n");
await sh(repo, ["add", "."]);
await sh(repo, ["commit", "-qm", "init"]);
await sh(repo, ["remote", "add", "origin", remote]);

const ghCalls: string[][] = [];
const prContexts: string[] = [];
const info = { environmentId: "env-gitact", label: "T", serverVersion: "0.1.14", cwd: root };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: vcsHandlers({
    pollMs: 60_000,
    stackedActions: {
      commitMessage: async () => null,
      pullRequest: async (_cwd, context) => {
        prContexts.push(context);
        return { title: "Add c", body: "- adds c.txt" };
      },
      gh: async (_cwd, args) => {
        ghCalls.push([...args]);
        if (args[1] === "view") return { code: 1, stdout: "", stderr: "no pull requests found" };
        return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
      },
    },
  }),
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

let n = 0;
const run = (input: Record<string, unknown>): Promise<any[]> =>
  call.value((c) =>
    c("git.runStackedAction", { actionId: `a${++n}`, cwd: repo, ...input }).pipe(
      Stream.runCollect,
      Effect.map((events) => Array.from(events as Iterable<unknown>)),
    ),
  );

describe("git.runStackedAction", () => {
  test("commit stages everything and reports each phase", async () => {
    writeFileSync(join(repo, "a.txt"), "two\n");
    const events = await run({ action: "commit", commitMessage: "Change a" });
    expect(events.map((e) => e.kind)).toEqual(["action_started", "phase_started", "action_finished"]);
    const { result } = events.at(-1);
    expect(result.commit).toMatchObject({ status: "created", subject: "Change a" });
    expect(result.toast.cta).toEqual({ kind: "run_action", label: "Push", action: { kind: "push" } });
    expect(await sh(repo, ["log", "-1", "--format=%s"])).toBe("Change a");
  });

  test("without a message the subject summarizes the staged files; nothing staged skips", async () => {
    writeFileSync(join(repo, "b.txt"), "new\n");
    const events = await run({ action: "commit" });
    expect(events.at(-1).result.commit.subject).toBe("Update b.txt");
    const again = await run({ action: "commit" });
    expect(again.at(-1).result.commit.status).toBe("skipped_no_changes");
  });

  test("commit_push on a new branch sets its upstream; a second push is up to date", async () => {
    writeFileSync(join(repo, "c.txt"), "c\n");
    const events = await run({ action: "commit_push", commitMessage: "Add c", featureBranch: true });
    const { result } = events.at(-1);
    expect(events[0].phases).toEqual(["branch", "commit", "push"]);
    expect(result.branch).toEqual({ status: "created", name: "openseek/add-c" });
    expect(result.push).toMatchObject({ status: "pushed", branch: "openseek/add-c", setUpstream: true });
    expect(await sh(remote, ["log", "-1", "--format=%s", "openseek/add-c"])).toBe("Add c");
    const again = await run({ action: "push" });
    expect(again.at(-1).result.push.status).toBe("skipped_up_to_date");
  });

  test("create_pr opens one through gh and returns its link", async () => {
    const events = await run({ action: "create_pr" });
    expect(events.at(-1).result.pr).toEqual({ status: "created", url: "https://github.com/o/r/pull/7", number: 7 });
    expect(ghCalls.map((a) => a.slice(0, 2).join(" "))).toEqual(["pr view", "pr create"]);
    // The writer saw the branch's commits over main and its title and body went to gh.
    expect(prContexts[0]).toContain("- Add c");
    expect(prContexts[0]).toContain("c.txt");
    expect(ghCalls[1]).toEqual(["pr", "create", "--title", "Add c", "--body", "- adds c.txt"]);
  });

  test("a moved checkout fails the action instead of committing", async () => {
    writeFileSync(join(repo, "d.txt"), "d\n");
    const events = await run({ action: "commit", commitMessage: "D", expectedBranch: "main" });
    expect(events.at(-1)).toMatchObject({ kind: "action_failed", phase: null });
    expect(events.at(-1).message).toContain("expected main");
  });
});
