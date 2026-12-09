// Handlers for the OpenCode-equivalent commands (docs/SLASH-COMMANDS.md).
// Most of them only name an action; packages/cli/tests/session-commands.test.ts
// runs those actions end to end.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRegistry } from "../../src/index.ts";
import type { CommandContext, CommandResult } from "../../src/types.ts";

const registry = defaultRegistry();
const run = (name: string, ctx: CommandContext = {}): Promise<CommandResult> => {
  const cmd = registry.get(name);
  if (!cmd) throw new Error(`not registered: ${name}`);
  return cmd.handle(ctx);
};

const tmp = mkdtempSync(join(tmpdir(), "openseek-parity-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// From packages/opencode/src/cli/cmd/tui/{app,component/prompt/index,routes/session/index}.tsx,
// command/index.ts (init, review) and docs/tui.mdx (details).
const OPENCODE = [
  "agents", "compact", "connect", "copy", "details", "editor", "exit", "export", "fork", "help",
  "init", "mcps", "models", "new", "org", "redo", "rename", "review", "sessions", "share", "skills",
  "status", "themes", "thinking", "timeline", "timestamps", "undo", "unshare", "variants",
  // aliases
  "clear", "continue", "orgs", "q", "quit", "resume", "summarize", "switch-org", "toggle-thinking", "toggle-timestamps",
];

test.each(OPENCODE)("OpenCode's /%s resolves to a real command", (name) => {
  const cmd = registry.get(name);
  expect(cmd).toBeDefined();
  expect(cmd?.isStub).toBe(false);
});

describe("session verbs", () => {
  test.each([
    ["undo", "undo-turn"],
    ["redo", "redo-turn"],
    ["share", "share-session"],
    ["unshare", "unshare-session"],
    ["editor", "open-editor"],
  ])("/%s emits %s", async (name, action) => {
    expect((await run(name)).payload.action).toBe(action);
  });

  test("/sessions passes the target through, under every alias", async () => {
    for (const name of ["sessions", "resume", "continue"]) {
      const r = await run(name, { args: ["3"] });
      expect(r.payload.action).toBe("sessions");
      expect(r.payload.data).toEqual({ target: "3" });
    }
  });

  test("/timeline and /fork pass the message number through", async () => {
    expect((await run("timeline", { args: ["2"] })).payload).toEqual({ action: "timeline", data: { turn: "2" } });
    expect((await run("fork", { args: ["2"] })).payload).toEqual({ action: "fork-session", data: { turn: "2" } });
    expect((await run("fork")).payload.data).toEqual({ turn: undefined });
  });

  test("/new empties the wire history and emits clear-history, like /clear", async () => {
    const messages: unknown[] = [{ role: "user" }];
    const r = await run("new", { session: { messages } });
    expect(r.payload.action).toBe("clear-history");
    expect(messages).toEqual([]);
  });

  test("/export passes a multi-word path through and defaults to none", async () => {
    expect((await run("export", { args: ["my", "log.md"] })).payload.data).toEqual({ path: "my log.md" });
    expect((await run("export")).payload.data).toEqual({ path: undefined });
  });

  test("/copy all emits copy-transcript; bare /copy stays copy-last", async () => {
    expect((await run("copy", { args: ["all"] })).payload.action).toBe("copy-transcript");
    expect((await run("copy")).payload.action).toBe("copy-last");
  });

  test.each([
    ["thinking", "thinking"],
    ["toggle-thinking", "thinking"],
    ["details", "details"],
    ["timestamps", "timestamps"],
    ["toggle-timestamps", "timestamps"],
  ])("/%s toggles the %s display", async (name, key) => {
    const r = await run(name);
    expect(r.payload.action).toBe("toggle-display");
    expect(r.payload.data).toEqual({ key });
  });
});

describe("/rename", () => {
  test("a title renames the session, including two-word titles", async () => {
    const r = await run("rename", { cwd: tmp, args: ["auth", "rewrite"], spawn: async () => ({ stdout: "", stderr: "", exitCode: 0 }) });
    expect(r.payload).toEqual({ action: "rename-session", data: { title: "auth rewrite" } });
  });

  test("an existing path keeps the git mv behavior", async () => {
    writeFileSync(join(tmp, "a.txt"), "x");
    const calls: string[][] = [];
    const r = await run("rename", {
      cwd: tmp,
      args: ["a.txt", "b.txt"],
      spawn: async (cmd) => {
        calls.push(cmd);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    expect(calls).toEqual([["git", "mv", "a.txt", "b.txt"]]);
    expect(r.payload.text).toContain("a.txt → b.txt");
  });
});

describe("agent turns", () => {
  test("/init scaffolds and submits a prompt showing only the command", async () => {
    const dir = join(tmp, "init");
    mkdirSync(dir);
    const r = await run("init", { cwd: dir, args: ["focus", "on", "tests"] });
    const data = r.payload.data as { prompt: string; display: string; root: string };
    expect(r.payload.action).toBe("submit-prompt");
    expect(existsSync(join(dir, ".openseek", "skills"))).toBe(true);
    expect(data.prompt).toContain("AGENTS.md");
    expect(data.prompt).toContain("focus on tests");
    expect(data.display).toBe("/init focus on tests");
  });

  test("/review defaults to uncommitted changes and takes a target", async () => {
    const bare = (await run("review")).payload;
    expect(bare.action).toBe("submit-prompt");
    expect((bare.data as { prompt: string }).prompt).toContain("uncommitted");
    expect((bare.data as { display: string }).display).toBe("/review");

    const pr = (await run("review", { args: ["123"] })).payload.data as { prompt: string; display: string };
    expect(pr.prompt).toContain("123");
    expect(pr.prompt).toContain("Do not edit files");
    expect(pr.display).toBe("/review 123");
  });
});

describe("/connect", () => {
  test("no argument opens the provider wizard", async () => {
    expect((await run("connect")).payload).toEqual({ action: "connect-provider", data: { provider: undefined } });
  });

  test("a known provider is preselected, an unknown one is rejected", async () => {
    expect((await run("connect", { args: ["openai"] })).payload.data).toEqual({ provider: "openai" });
    const bad = await run("connect", { args: ["nope"] });
    expect(bad.payload.action).toBeUndefined();
    expect(bad.payload.text).toContain("unknown provider");
  });
});

describe("/variants", () => {
  test("lists variants and marks the current one", async () => {
    const r = await run("variants", { session: { effort: "medium" } });
    expect(r.payload.text).toContain("* high");
    expect((r.payload.data as { current: string }).current).toBe("high");
  });

  test("switches through set-effort in /effort vocabulary", async () => {
    const session: NonNullable<CommandContext["session"]> = { effort: "low" };
    const r = await run("variants", { args: ["max"], session });
    expect(r.payload.action).toBe("set-effort");
    expect(session.effort).toBe("high");
    expect((r.payload.data as { effort: string }).effort).toBe("high");
  });

  test("rejects unknown variants", async () => {
    expect((await run("variants", { args: ["turbo"] })).payload.text).toContain("unknown variant");
  });
});

describe("/agents", () => {
  test("lists the modes with the current one marked", async () => {
    const r = await run("agents", { session: { mode: "plan" } });
    expect(r.payload.text).toContain("* plan");
    expect(r.payload.text).toContain("yolo");
  });

  test("switches mode", async () => {
    const session: NonNullable<CommandContext["session"]> = { mode: "agent" };
    const r = await run("agents", { args: ["yolo"], session });
    expect(r.payload.action).toBe("set-mode");
    expect(session.mode).toBe("yolo");
  });

  test("rejects names that are not modes", async () => {
    expect((await run("agents", { args: ["constructor"] })).payload.action).toBeUndefined();
  });
});

describe("/mcp", () => {
  const home = join(tmp, "home");
  const cwd = join(tmp, "project");
  const state = { home };
  const file = join(cwd, ".openseek", "mcp.json");

  test("explains how to add servers when there are none", async () => {
    const r = await run("mcp", { cwd, state });
    expect(r.payload.text).toContain("no MCP servers");
    expect(r.payload.text).not.toMatch(/v1\.\d/);
  });

  test("lists, disables and re-enables a configured server", async () => {
    mkdirSync(join(cwd, ".openseek"), { recursive: true });
    writeFileSync(file, JSON.stringify({ servers: { foo: { transport: "stdio", command: "uvx" } } }));
    expect((await run("mcps", { cwd, state })).payload.text).toContain("foo [enabled] stdio uvx");

    const off = await run("mcp", { cwd, state, args: ["disable", "foo"] });
    expect(off.payload.text).toContain("disabled");
    expect(JSON.parse(readFileSync(file, "utf8")).servers.foo.disabled).toBe(true);
    expect((await run("mcp", { cwd, state })).payload.text).toContain("foo [disabled]");

    await run("mcp", { cwd, state, args: ["enable", "foo"] });
    expect(JSON.parse(readFileSync(file, "utf8")).servers.foo.disabled).toBeUndefined();
  });

  test("reports unknown servers and bad usage", async () => {
    expect((await run("mcp", { cwd, state, args: ["disable", "nope"] })).payload.text).toContain("unknown MCP server");
    expect((await run("mcp", { cwd, state, args: ["disable"] })).payload.text).toContain("usage");
    expect((await run("mcp", { cwd, state, args: ["bogus"] })).payload.text).toContain("usage");
  });
});
