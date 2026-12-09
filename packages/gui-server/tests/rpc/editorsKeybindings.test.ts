import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EDITORS } from "@openseek-gui/contracts";
import { DEFAULT_KEYBINDINGS } from "@openseek-gui/shared/keybindings";

import { availableEditors, editorArgs, editorHandlers } from "../../src/rpc/handlers/editors.ts";
import { KeybindingsStore } from "../../src/rpc/keybindings.ts";

const dir = mkdtempSync(join(tmpdir(), "editors-"));
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "code"), "#!/bin/sh\n");
chmodSync(join(bin, "code"), 0o755);
writeFileSync(join(dir, "a.ts"), "x\n");
const editor = (id: string) => EDITORS.find((e) => e.id === id)!;

describe("editors", () => {
  test("only editors with a command on PATH are offered", () => {
    const ids = availableEditors(bin);
    expect(ids).toContain("vscode");
    expect(ids).not.toContain("cursor");
  });

  test("each launch style addresses a position the way that editor expects", () => {
    const file = join(dir, "a.ts");
    expect(editorArgs(editor("vscode"), { cwd: file, editor: "vscode", position: { line: 3, column: 2 } })).toEqual([
      "--goto",
      `${file}:3:2`,
    ]);
    expect(editorArgs(editor("vscode"), { cwd: dir, editor: "vscode" })).toEqual(["--new-window", dir]);
    expect(editorArgs(editor("vscode"), { cwd: `${file}:7`, editor: "vscode" })).toEqual(["--goto", `${file}:7`]);
    expect(
      editorArgs(editor("idea"), { cwd: file, editor: "idea", projectRoot: dir, position: { line: 5, column: 2 } }),
    ).toEqual([dir, "--line", "5", "--column", "1", file]);
    expect(editorArgs(editor("zed"), { cwd: file, editor: "zed", position: { line: 4 } })).toEqual([`${file}:4`]);
  });

  test("unknown or missing editors fail typed", async () => {
    const launched: string[][] = [];
    const handlers = editorHandlers((command, args) => launched.push([command, ...args])) as any;
    await expect(handlers["shell.openInEditor"]({ cwd: dir, editor: "nope" })).rejects.toMatchObject({
      _tag: "ExternalLauncherUnknownEditorError",
    });
    expect(launched).toEqual([]);
  });
});

describe("keybindings", () => {
  test("no file means the defaults; a saved rule replaces its command's defaults", () => {
    const store = new KeybindingsStore(join(dir, "kb.json"));
    const defaults = store.resolved();
    expect(defaults.length).toBeGreaterThan(0);
    const command = DEFAULT_KEYBINDINGS[0]!.command;
    const result = store.upsert({ key: "mod+shift+9", command });
    const forCommand = result.keybindings.filter((k: any) => k.command === command);
    expect(forCommand.some((k: any) => k.shortcut.key === "9")).toBe(true);
    const saved = JSON.parse(readFileSync(join(dir, "kb.json"), "utf8"));
    expect(saved.at(-1)).toEqual({ key: "mod+shift+9", command });
    // Other defaults of the command stay, saved alongside.
    const siblings = DEFAULT_KEYBINDINGS.filter((d) => d.command === command).length;
    expect(saved.length).toBe(siblings + 1);
  });

  test("replace swaps one rule; remove drops it; spelling variants match", () => {
    const store = new KeybindingsStore(join(dir, "kb2.json"));
    const command = DEFAULT_KEYBINDINGS[0]!.command;
    store.upsert({ key: "mod+shift+8", command });
    store.upsert({ key: "mod+shift+7", command, replace: { key: "mod+shift+8", command } });
    expect(store.rules().some((r) => r.key === "mod+shift+8")).toBe(false);
    store.remove({ key: "mod+shift+7", command });
    expect(store.rules().some((r) => r.key === "mod+shift+7")).toBe(false);
    expect(() => store.upsert({ key: "", command })).toThrow();
  });
});
