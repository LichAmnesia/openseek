// The OpenCode-equivalent session commands, end to end: slash text → parser →
// registry → dispatchSlash → session controller → real files and git. Only the
// renderer and the model are faked.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRegistry } from "@openseek/command";
import { defaultProvider, type OpenSeekMessage } from "@openseek/provider";
import { parseSlashCommand, type TranscriptMessage } from "@openseek/tui";
import { buildSlashCommandSpecs } from "../src/interactive.ts";
import { dispatchSlash, type SlashContext } from "../src/runtime-switch.ts";
import { createSessionController, type SessionHost } from "../src/session-controller.ts";
import { createSessionStore } from "../src/session-store.ts";
import { createTurnSnapshots } from "../src/turn-snapshot.ts";

let root: string;
let cwd: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "openseek-sess-")));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "a.txt"), "original\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function harness(overrides: Partial<SlashContext> = {}, busy = () => false) {
  let rows: TranscriptMessage[] = [];
  let seq = 0;
  const wire: OpenSeekMessage[] = [];
  const h = {
    draft: "",
    idle: 0,
    scrolled: [] as string[],
    copied: [] as string[],
    opened: [] as string[],
    prompts: [] as Array<[string, string]>,
    toggled: [] as string[],
  };
  const addRow = (row: TranscriptMessage): void => {
    rows = [...rows, row];
  };
  const host: SessionHost = {
    cwd,
    provider: () => "deepseek",
    model: () => "m1",
    rows: () => rows,
    setRows: (next) => {
      rows = next;
    },
    wire,
    setDraft: (text) => {
      h.draft = text;
    },
    setIdle: () => {
      h.idle += 1;
    },
    note: (text) => addRow({ id: `n${++seq}`, kind: "system", text }),
    isBusy: busy,
    display: () => ({ thinking: false, details: false }),
    scrollToRow: (id) => h.scrolled.push(id),
    copy: (text) => {
      h.copied.push(text);
      return true;
    },
    openInEditor: async (path) => {
      h.opened.push(path);
    },
  };
  const store = createSessionStore(join(root, "sessions"));
  const ctl = createSessionController(host, {
    store,
    snapshots: createTurnSnapshots({ cwd, dir: join(root, "snapshots") }),
    sharedDir: join(root, "shared"),
  });
  const registry = defaultRegistry();
  const specs = buildSlashCommandSpecs(registry.list());
  const ctx: SlashContext = {
    current: { provider: defaultProvider(), modelId: "m1", apiKey: "k" },
    abortInflight: () => {},
    bumpEpoch: () => 0,
    awaitInflight: async () => {},
    destroyMount: async () => {},
    appendRow: addRow,
    clearMessages: () => {
      rows = [];
      wire.length = 0;
      ctl.reset();
    },
    resolveResult: () => {},
    sessionOps: ctl,
    toggleDisplay: (key) => {
      h.toggled.push(key);
      return true;
    },
    submitPrompt: (prompt, display) => h.prompts.push([prompt, display]),
    runCommand: async (name, args) =>
      registry.get(name)?.handle({ cwd, args, session: { messages: wire } }) ?? null,
    ...overrides,
  };
  return {
    h,
    ctl,
    store,
    wire,
    rows: () => rows,
    notes: () => rows.filter((r) => r.kind === "system").map((r) => (r as { text: string }).text),
    last: () => (rows.at(-1) as { text: string }).text,
    async slash(line: string) {
      const cmd = parseSlashCommand(line, specs);
      if (!cmd) throw new Error(`not a slash command: ${line}`);
      await dispatchSlash(ctx, cmd);
    },
    /** One model turn: the steps interactive.ts takes, with `edit` as the agent. */
    async turn(text: string, edit: () => void = () => {}) {
      const handle = ctl.beginTurn(text);
      addRow({ id: `u${++seq}`, kind: "user", text });
      wire.push({ role: "user", content: [{ type: "text", text }] });
      await handle.snapshot();
      edit();
      const reply = `reply to ${text}`;
      addRow({ id: `a${++seq}`, kind: "assistant-text", text: reply });
      wire.push({ role: "assistant", content: [{ type: "text", text: reply }] });
      ctl.persist();
    },
  };
}

const userTexts = (rows: TranscriptMessage[]): string[] =>
  rows.flatMap((r) => (r.kind === "user" ? [r.text] : []));

describe("/undo and /redo", () => {
  test("undo drops the turn, reverts files and restores the prompt; redo brings it all back", async () => {
    const t = harness();
    await t.turn("first");
    await t.turn("second", () => {
      writeFileSync(join(cwd, "a.txt"), "edited\n");
      writeFileSync(join(cwd, "created.txt"), "new\n");
    });

    await t.slash("/undo");
    expect(userTexts(t.rows())).toEqual(["first"]);
    expect(t.wire.length).toBe(2);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(cwd, "created.txt"))).toBe(false);
    expect(t.h.draft).toBe("second");
    expect(t.last()).toContain("2 file(s) reverted");

    await t.slash("/redo");
    expect(userTexts(t.rows())).toEqual(["first", "second"]);
    expect(t.wire.length).toBe(4);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("edited\n");
    expect(existsSync(join(cwd, "created.txt"))).toBe(true);
    expect(t.h.draft).toBe("");
  });

  test("undo steps back one turn at a time", async () => {
    const t = harness();
    await t.turn("one", () => writeFileSync(join(cwd, "a.txt"), "1\n"));
    await t.turn("two", () => writeFileSync(join(cwd, "a.txt"), "2\n"));
    await t.slash("/undo");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("1\n");
    await t.slash("/undo");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("original\n");
    expect(t.wire.length).toBe(0);
    await t.slash("/undo");
    expect(t.last()).toContain("nothing to undo");
  });

  test("a new message clears the redo stack", async () => {
    const t = harness();
    await t.turn("one");
    await t.slash("/undo");
    await t.turn("other");
    await t.slash("/redo");
    expect(t.last()).toContain("nothing to redo");
    expect(userTexts(t.rows())).toEqual(["other"]);
  });

  test("undo survives /compact rewriting the wire history", async () => {
    const t = harness();
    await t.turn("one");
    await t.turn("two");
    t.wire.length = 1;
    await t.slash("/undo");
    expect(t.wire.length).toBe(2);
  });

  test("refused while a turn is running", async () => {
    const t = harness({}, () => true);
    await t.turn("one");
    await t.slash("/undo");
    expect(t.last()).toContain("Ctrl+C");
    expect(userTexts(t.rows())).toEqual(["one"]);
  });

  test("outside a git repo it still rewinds the conversation", async () => {
    const t = harness();
    rmSync(join(cwd, ".git"), { recursive: true });
    await t.turn("one");
    await t.slash("/undo");
    expect(userTexts(t.rows())).toEqual([]);
    expect(t.last()).toContain("conversation only");
  });
});

describe("/sessions", () => {
  test("persists, lists and switches, under every alias", async () => {
    const t = harness();
    await t.turn("old topic");
    const oldId = t.ctl.id();
    await t.slash("/new");
    expect(t.rows()).toEqual([]);
    expect(t.ctl.id()).not.toBe(oldId);
    await t.turn("new topic");

    await t.slash("/sessions");
    expect(t.last()).toContain("old topic");
    expect(t.last()).toContain("new topic");

    await t.slash(`/resume ${oldId}`);
    expect(t.ctl.id()).toBe(oldId);
    expect(userTexts(t.rows())).toEqual(["old topic"]);
    expect(t.wire.length).toBe(2);

    // Sorted by last update, so 1 is the session we just left.
    await t.slash("/continue 1");
    expect(userTexts(t.rows())).toEqual(["new topic"]);
  });

  test("/clear also rotates to a new session and keeps the old one", async () => {
    const t = harness();
    await t.turn("kept");
    const id = t.ctl.id();
    await t.slash("/clear");
    expect(t.ctl.id()).not.toBe(id);
    expect(t.store.load(id)?.title).toBe("kept");
  });

  test("only lists sessions of this project", async () => {
    const t = harness();
    t.store.save({
      id: "other",
      title: "elsewhere",
      cwd: "/some/other/place",
      provider: "p",
      model: "m",
      createdAt: 1,
      updatedAt: 2,
      wire: [],
      rows: [],
    });
    await t.slash("/sessions");
    expect(t.last()).toContain("no saved sessions");
  });

  test("reports unknown targets, and refuses to switch mid-turn", async () => {
    const t = harness();
    await t.slash("/sessions nope");
    expect(t.last()).toContain("no session matches");
    const busy = harness({}, () => true);
    await busy.slash("/sessions 1");
    expect(busy.last()).toContain("Ctrl+C");
  });

  test("session files are private", async () => {
    const t = harness();
    await t.turn("secret");
    const file = join(t.store.dir, `${t.ctl.id()}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("/fork", () => {
  test("copies the whole session under a new id", async () => {
    const t = harness();
    await t.turn("one");
    const source = t.ctl.id();
    await t.slash("/fork");
    expect(t.ctl.id()).not.toBe(source);
    expect(t.ctl.title()).toBe("one (fork)");
    expect(t.wire.length).toBe(2);
    expect(t.store.load(source)).not.toBeNull();
    expect(t.store.load(t.ctl.id())?.title).toBe("one (fork)");
  });

  test("/fork <n> keeps what came before message n and puts n in the composer", async () => {
    const t = harness();
    await t.turn("one");
    await t.turn("two");
    await t.turn("three");
    await t.slash("/fork 2");
    expect(userTexts(t.rows())).toEqual(["one"]);
    expect(t.wire.length).toBe(2);
    expect(t.h.draft).toBe("two");
  });

  test("rejects bad numbers and histories rewritten by /compact", async () => {
    const t = harness();
    await t.slash("/fork");
    expect(t.last()).toContain("nothing to fork");
    await t.turn("one");
    await t.turn("two");
    await t.slash("/fork 9");
    expect(t.last()).toContain("no message 9");
    t.wire.splice(0, 2);
    await t.slash("/fork 1");
    expect(t.last()).toContain("/compact");
  });
});

test("undoing the only turn saves the emptied session and hides it from /sessions", async () => {
  const t = harness();
  await t.turn("gone");
  const id = t.ctl.id();
  await t.slash("/undo");
  expect(t.store.load(id)?.wire).toEqual([]);
  expect(t.ctl.title()).toBe("");
  await t.slash("/sessions");
  expect(t.last()).toContain("no saved sessions");
});

test("redoing the only turn brings its title back", async () => {
  const t = harness();
  await t.turn("first message");
  await t.slash("/undo");
  await t.slash("/redo");
  expect(t.ctl.title()).toBe("first message");
  await t.slash("/sessions");
  expect(t.last()).toContain("first message");
});

test("/new does not overwrite the saved session with an empty one", async () => {
  const t = harness();
  await t.turn("kept");
  const id = t.ctl.id();
  await t.slash("/new");
  expect(t.store.load(id)?.wire.length).toBe(2);
});

test("/rename retitles the session and persists it", async () => {
  const t = harness();
  await t.turn("one");
  await t.slash("/rename auth rewrite");
  expect(t.ctl.title()).toBe("auth rewrite");
  expect(t.store.load(t.ctl.id())?.title).toBe("auth rewrite");
});

describe("/timeline", () => {
  test("lists the user messages and jumps to one", async () => {
    const t = harness();
    await t.turn("one");
    await t.turn("two");
    await t.slash("/timeline");
    expect(t.last()).toContain("1. one");
    expect(t.last()).toContain("2. two");

    const target = t.rows().find((r) => r.kind === "user" && r.text === "two");
    const before = t.rows().length;
    await t.slash("/timeline 2");
    expect(t.h.scrolled).toEqual([target?.id as string]);
    expect(t.rows().length).toBe(before);
  });

  test("handles empty sessions and bad numbers", async () => {
    const t = harness();
    await t.slash("/timeline");
    expect(t.last()).toContain("no messages");
    await t.turn("one");
    await t.slash("/timeline 7");
    expect(t.last()).toContain("no message 7");
  });
});

describe("/export", () => {
  test("writes Markdown to ./session-<id>.md and opens it", async () => {
    const t = harness();
    await t.turn("hello");
    await t.slash("/export");
    const path = join(cwd, `session-${t.ctl.id()}.md`);
    const md = readFileSync(path, "utf8");
    expect(md).toContain("## User");
    expect(md).toContain("hello");
    expect(md).toContain("reply to hello");
    expect(t.h.opened).toEqual([path]);
  });

  test("honors an explicit path, creating directories", async () => {
    const t = harness();
    await t.turn("hello");
    await t.slash("/export out/log.md");
    expect(existsSync(join(cwd, "out", "log.md"))).toBe(true);
  });

  test("refuses an empty session", async () => {
    const t = harness();
    await t.slash("/export");
    expect(t.last()).toContain("nothing to export");
    expect(t.h.opened).toEqual([]);
  });
});

describe("/share and /unshare", () => {
  test("writes a private local file, copies the path, and unshare deletes it", async () => {
    const t = harness();
    await t.turn("hello");
    await t.slash("/share");
    const path = join(root, "shared", `${t.ctl.id()}.md`);
    expect(readFileSync(path, "utf8")).toContain("hello");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(t.h.copied).toEqual([path]);
    expect(t.last()).toContain(path);
    expect(t.last()).toContain("No cloud");
    expect(t.store.load(t.ctl.id())?.sharedPath).toBe(path);

    await t.slash("/unshare");
    expect(existsSync(path)).toBe(false);
    expect(t.store.load(t.ctl.id())?.sharedPath).toBeUndefined();
    await t.slash("/unshare");
    expect(t.last()).toContain("not shared");
  });

  test("a resumed session still knows its shared file", async () => {
    const t = harness();
    await t.turn("hello");
    const id = t.ctl.id();
    await t.slash("/share");
    await t.slash("/new");
    await t.turn("other");
    await t.slash(`/sessions ${id}`);
    await t.slash("/unshare");
    expect(existsSync(join(root, "shared", `${id}.md`))).toBe(false);
  });

  test("refuses an empty session", async () => {
    const t = harness();
    await t.slash("/share");
    expect(t.last()).toContain("nothing to share");
  });
});

test("/copy all copies the transcript as Markdown", async () => {
  const t = harness();
  await t.turn("hello");
  await t.slash("/copy all");
  expect(t.h.copied[0]).toContain("reply to hello");
});

test.each([
  ["/thinking", "thinking"],
  ["/toggle-thinking", "thinking"],
  ["/details", "details"],
  ["/timestamps", "timestamps"],
])("%s flips the %s toggle and confirms it", async (line, key) => {
  const t = harness();
  await t.slash(line);
  expect(t.h.toggled).toEqual([key]);
  expect(t.last()).toContain("shown");
});

describe("/init and /review", () => {
  test("/review starts an agent turn showing only the command", async () => {
    const t = harness();
    await t.slash("/review 42");
    const [[prompt, display]] = t.h.prompts as [[string, string]];
    expect(prompt).toContain("42");
    expect(display).toBe("/review 42");
  });

  test("/init reports the scaffold, then starts the turn", async () => {
    const t = harness();
    await t.slash("/init");
    expect(existsSync(join(cwd, ".openseek"))).toBe(true);
    expect(t.last()).toContain("created");
    expect(t.h.prompts[0]?.[0]).toContain("AGENTS.md");
    expect(t.h.prompts[0]?.[1]).toBe("/init");
  });
});

test("/agents <mode> reaches setMode; /variants <v> reaches setEffort", async () => {
  const modes: string[] = [];
  const efforts: string[] = [];
  const t = harness({ setMode: (m) => modes.push(m), setEffort: (e) => efforts.push(e) });
  await t.slash("/agents plan");
  await t.slash("/variants max");
  expect(modes).toEqual(["plan"]);
  expect(efforts).toEqual(["max"]);
});

test("/editor runs the composer hook, and says so when the host has none", async () => {
  let composed = 0;
  const t = harness({
    composeInEditor: async () => {
      composed += 1;
    },
  });
  await t.slash("/editor");
  expect(composed).toBe(1);
  const bare = harness();
  await bare.slash("/editor");
  expect(bare.last()).toContain("not available");
});

test("aliases show up in the autocomplete specs and parse as commands", () => {
  const specs = buildSlashCommandSpecs(defaultRegistry().list());
  const names = specs.map((s) => s.name);
  for (const name of ["/sessions", "/resume", "/continue", "/summarize", "/models", "/themes", "/mcps", "/provider", "/quit", "/q"]) {
    expect(names).toContain(name);
  }
  expect(new Set(names).size).toBe(names.length);
  expect(parseSlashCommand("/resume", specs)).toEqual({ type: "command", name: "resume", args: [] });
  expect(parseSlashCommand("/models", specs)?.type).toBe("model");
  expect(parseSlashCommand("/q", specs)?.type).toBe("quit");
  expect(parseSlashCommand("/advisor", specs)?.type).toBe("unknown");
});
