import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitCheckpointer } from "../../src/orch2/checkpoints.ts";
import { Dispatcher, type TurnRunner } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { OrchStore, projectRecord } from "../../src/orch2/store.ts";
import type { RpcCall } from "../../src/mcp/server.ts";
import type { CallerModes } from "../../src/mcp/toolkits/common.ts";
import { projectTools } from "../../src/mcp/toolkits/project.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { sourceControlHandlers } from "../../src/rpc/handlers/sourceControl.ts";
import type { PlainHandlers } from "../../src/rpc/server.ts";
import { SettingsStore } from "../../src/rpc/settings.ts";
import { callerAs, toolClient } from "./toolkitHarness.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-project-tools-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runner: TurnRunner = { run: async () => ({ status: "completed" as const }) };
const info = { environmentId: "env-test", label: "Test", serverVersion: "0.0.0", cwd: dir };

let store: OrchStore;
let handlers: PlainHandlers;
let modes: () => CallerModes;
let client: ReturnType<typeof toolClient>;
let n = 0;

const rpc: RpcCall = async <T>(method: string, payload: unknown) => {
  const handler = handlers[method];
  if (!handler) throw new Error(`No RPC method ${method}`);
  return (await (handler as (p: unknown, c: { signal: AbortSignal }) => Promise<unknown>)(payload, {
    signal: AbortSignal.timeout(30_000),
  })) as T;
};

beforeEach(() => {
  const root = join(dir, `run-${++n}`);
  mkdirSync(root, { recursive: true });
  store = new OrchStore(join(root, "state.sqlite"));
  const dispatcher = new Dispatcher(store, runner, new GitCheckpointer());
  handlers = {
    ...bootHandlers(info, () => [], new SettingsStore()),
    ...orch2Handlers(store, dispatcher, {
      scratchRoot: join(root, "scratch"),
      projectsRoot: join(root, "projects"),
      worktreesRoot: join(root, "worktrees"),
    }),
    ...sourceControlHandlers({ homeDir: root }),
  };
  modes = callerAs();
  client = toolClient(
    projectTools({
      rpc,
      listProjects: () =>
        [...store.projects.values()].filter((project) => project.deletedAt === null).map(projectRecord),
      caller: () => modes(),
      isScratchProject: (projectId) => store.projects.get(projectId)?.workspaceRoot === join(root, "scratch"),
    }),
  );
});

const folder = (name: string) => {
  const path = join(dir, `${name}-${++n}`);
  mkdirSync(path, { recursive: true });
  return path;
};

describe("openseek_project_*", () => {
  test("create registers a folder; list, read and update see it", async () => {
    const workspaceRoot = folder("app");
    const created = await client.call("openseek_project_create", { title: "App", workspaceRoot });
    expect(created.isError).toBe(false);
    const project = created.structuredContent as { id: string; title: string; workspaceRoot: string };
    expect(project).toMatchObject({ title: "App", workspaceRoot, scripts: [], defaultModelSelection: null });

    const listed = await client.call("openseek_project_list", { limit: 10 });
    expect(listed.structuredContent).toMatchObject({ nextCursor: null });
    expect((listed.structuredContent?.projects as Array<{ id: string }>).map((p) => p.id)).toEqual([project.id]);

    const updated = await client.call("openseek_project_update", {
      projectId: project.id,
      title: "Renamed",
      scripts: [{ id: "test", name: "Test", command: "bun test", icon: "test", runOnWorktreeCreate: false }],
    });
    expect(updated.isError).toBe(false);
    expect(updated.structuredContent).toMatchObject({ title: "Renamed" });
    expect((updated.structuredContent?.scripts as unknown[]).length).toBe(1);
    expect(store.projects.get(project.id)?.title).toBe("Renamed");

    const read = await client.call("openseek_project_read", { projectId: project.id });
    expect(read.structuredContent).toMatchObject({ id: project.id, title: "Renamed" });
  });

  test("list pages with a cursor", async () => {
    for (const name of ["a", "b", "c"])
      await client.call("openseek_project_create", { title: name, workspaceRoot: folder(name) });
    const first = await client.call("openseek_project_list", { limit: 2 });
    expect((first.structuredContent?.projects as unknown[]).length).toBe(2);
    expect(first.structuredContent?.nextCursor).toBe(2);
    const rest = await client.call("openseek_project_list", { cursor: 2, limit: 2 });
    expect((rest.structuredContent?.projects as unknown[]).length).toBe(1);
    expect(rest.structuredContent?.nextCursor).toBeNull();
  });

  test("create refuses a registered folder, a missing folder, and a default model", async () => {
    const workspaceRoot = folder("taken");
    await client.call("openseek_project_create", { title: "One", workspaceRoot });
    expect(await client.errorText("openseek_project_create", { title: "Two", workspaceRoot })).toBe(
      "The workspace is already registered to a project.",
    );
    const missing = join(dir, `missing-${++n}`);
    expect(await client.errorText("openseek_project_create", { title: "M", workspaceRoot: missing })).toContain(
      "createWorkspaceRootIfMissing",
    );
    const made = await client.call("openseek_project_create", {
      title: "M",
      workspaceRoot: missing,
      createWorkspaceRootIfMissing: true,
    });
    expect(made.isError).toBe(false);
    expect(existsSync(missing)).toBe(true);
    expect(
      await client.errorText("openseek_project_create", {
        title: "X",
        workspaceRoot: folder("x"),
        defaultModelSelection: { instanceId: "openseek", model: "default" },
      }),
    ).toContain("openseek_project_update");
  });

  test("create from a title alone makes a starter repository", async () => {
    const created = await client.call("openseek_project_create", { title: "Starter" });
    expect(created.isError).toBe(false);
    const project = created.structuredContent as { workspaceRoot: string };
    expect(existsSync(join(project.workspaceRoot, ".git"))).toBe(true);
    expect(
      await client.errorText("openseek_project_create", {
        title: "With scripts",
        scripts: [{ id: "s", name: "S", command: "x", icon: "play", runOnWorktreeCreate: false }],
      }),
    ).toContain("takes only a title");
  });

  test("update refuses fields OpenSeek projects do not keep", async () => {
    const created = await client.call("openseek_project_create", { title: "P", workspaceRoot: folder("p") });
    const projectId = (created.structuredContent as { id: string }).id;
    expect(await client.errorText("openseek_project_update", { projectId, autoPull: true })).toContain(
      "cannot set autoPull",
    );
    expect(await client.errorText("openseek_project_update", { projectId: "nope", title: "x" })).toBe(
      "The project was not found.",
    );
  });

  test("delete needs force for a project with threads, and refuses the scratch project", async () => {
    const created = await client.call("openseek_project_create", { title: "D", workspaceRoot: folder("d") });
    const projectId = (created.structuredContent as { id: string }).id;
    await rpc("orchestration.dispatchCommand", {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: `cmd-${++n}`,
      threadId: `thread-${n}`,
      projectId,
      title: "T",
      modelSelection: { instanceId: "openseek", model: "default" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    expect(await client.errorText("openseek_project_delete", { projectId })).toBe(
      "The project is not empty; force=true is required to delete it.",
    );
    const deleted = await client.call("openseek_project_delete", { projectId, force: true });
    expect(deleted.isError).toBe(false);
    expect(deleted.structuredContent?.deletedAt).toBeString();
    expect(store.projects.get(projectId)?.deletedAt).not.toBeNull();

    const scratch = (await rpc<{ projectId: string }>("projects.ensureScratch", {})).projectId;
    expect(await client.errorText("openseek_project_delete", { projectId: scratch })).toContain("scratch project");
  });

  test("writes need a live full-access/default caller", async () => {
    modes = callerAs({ runtimeMode: "approval-required" });
    expect(await client.errorText("openseek_project_create", { title: "x", workspaceRoot: folder("w") })).toContain(
      "full-access/default",
    );
    modes = callerAs({ live: false });
    expect(await client.errorText("openseek_project_create", { title: "x", workspaceRoot: folder("w") })).toContain(
      "no longer owns an active thread run",
    );
    // Reads stay open.
    expect((await client.call("openseek_project_list")).isError).toBe(false);
  });

  test("another environment's id is refused", async () => {
    expect(await client.errorText("openseek_project_list", { environmentId: "elsewhere" })).toContain(
      "no linked environments",
    );
    expect((await client.call("openseek_project_list", { environmentId: "env-test" })).isError).toBe(false);
  });

  test("clone copies a repository into a new folder", async () => {
    const origin = folder("origin");
    execFileSync("git", ["init", "-q", origin]);
    writeFileSync(join(origin, "README.md"), "hi\n");
    execFileSync("git", ["-C", origin, "add", "."]);
    execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    const destinationPath = join(dir, `clone-${++n}`);
    const cloned = await client.call("openseek_project_clone", { remoteUrl: origin, destinationPath });
    expect(cloned.isError).toBe(false);
    expect(cloned.structuredContent).toMatchObject({ cwd: destinationPath, remoteUrl: origin, repository: null });
    expect(existsSync(join(destinationPath, "README.md"))).toBe(true);
    expect(await client.errorText("openseek_project_clone", { remoteUrl: origin, destinationPath })).toContain(
      "isn't empty",
    );
  });
});
