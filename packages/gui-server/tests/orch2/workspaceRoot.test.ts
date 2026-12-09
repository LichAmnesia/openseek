import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { GitCheckpointer } from "../../src/orch2/checkpoints.ts";
import { Dispatcher, type TurnRunner } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore } from "../../src/orch2/store.ts";
import { normalizeWorkspaceRoot } from "../../src/orch2/workspaceRoot.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { rpc } from "../rpc/harness.ts";

describe("normalizeWorkspaceRoot", () => {
  const home = "/Users/dev";
  test("expands ~ once", () => {
    expect(normalizeWorkspaceRoot("~", home)).toBe(home);
    expect(normalizeWorkspaceRoot("~/code/app/", home)).toBe("/Users/dev/code/app");
  });
  test("an absolute path typed after the prefilled ~/ is that absolute path", () => {
    expect(normalizeWorkspaceRoot("~//private/tmp/storefront/", home)).toBe("/private/tmp/storefront");
    expect(normalizeWorkspaceRoot("~///srv//app/../web", home)).toBe("/srv/web");
  });
  test("keeps absolute paths and collapses their dot segments", () => {
    expect(normalizeWorkspaceRoot("  /srv/app/./x/..  ", home)).toBe("/srv/app");
  });
  test("rejects relative and empty paths", () => {
    expect(() => normalizeWorkspaceRoot("code/app", home)).toThrow(/absolute path/);
    expect(() => normalizeWorkspaceRoot("~user/app", home)).toThrow(/absolute path/);
    expect(() => normalizeWorkspaceRoot("   ", home)).toThrow(/absolute path/);
  });
});

describe("projects.mutate", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch2-root-"));
  const info = { environmentId: "env-root", label: "T", serverVersion: "0.1.14", cwd: dir };
  const runner: TurnRunner = { run: async () => ({ status: "completed" as const }) };
  const store = new OrchStore();
  const checkpointer = new GitCheckpointer();
  const server = startUpstreamServer({
    host: "127.0.0.1",
    port: 0,
    info,
    handlers: {
      ...bootHandlers(info),
      ...orch2Handlers(store, new Dispatcher(store, runner, checkpointer), {
        scratchRoot: join(dir, "scratch"),
        projectsRoot: join(dir, "projects"),
        checkpointer,
        worktreesRoot: join(dir, "worktrees"),
      }),
    },
  });
  const call = rpc(server.port!);
  afterAll(() => server.stop(true));
  const mutate = (input: Record<string, unknown>) => call.value((c) => c("projects.mutate", input as never));

  test("stores ~/ + absolute path as the absolute path, and expands ~/ on update", async () => {
    await mutate({ type: "project.create", commandId: "c1", projectId: "p1", title: "Shop", workspaceRoot: `~/${dir}/` });
    expect(store.projects.get("p1")?.workspaceRoot).toBe(dir);
    await mutate({ type: "project.update", commandId: "c2", projectId: "p1", workspaceRoot: "~/shop" });
    expect(store.projects.get("p1")?.workspaceRoot).toBe(join(homedir(), "shop"));
  });

  test("rejects a relative folder", async () => {
    const error = await mutate({ type: "project.create", commandId: "c3", projectId: "p2", title: "X", workspaceRoot: "shop" }).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(String((error as { message?: string })?.message ?? error)).toContain("absolute path");
    expect(store.projects.has("p2")).toBe(false);
  });
});
