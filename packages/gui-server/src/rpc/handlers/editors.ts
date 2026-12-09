// shell.openInEditor and the editors ServerConfig advertises: which of upstream's editors have
// a command on PATH (plus the system file manager), and how each takes a file and position.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import {
  EDITORS,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
} from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";

type Editor = (typeof EDITORS)[number];

export interface LaunchInput {
  readonly cwd: string;
  readonly editor: string;
  readonly position?: { readonly line?: number; readonly column?: number };
  readonly projectRoot?: string;
  readonly reveal?: boolean;
}

/** The first of `commands` found on PATH. */
export function whichCommand(commands: readonly string[], path = process.env.PATH ?? ""): string | null {
  for (const command of commands) {
    for (const dir of path.split(delimiter)) {
      if (dir && existsSync(join(dir, command))) return join(dir, command);
    }
  }
  return null;
}

const fileManagerCommand = () =>
  process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : whichCommand(["xdg-open"]);

/** Editors upstream knows that this computer can launch, in upstream's order. */
export function availableEditors(path?: string): string[] {
  return EDITORS.flatMap((editor: Editor) => {
    if (editor.commands === null) return fileManagerCommand() ? [editor.id] : [];
    return whichCommand(editor.commands, path) ? [editor.id] : [];
  });
}

/** `path:line:col` suffixes, read only when no explicit position came with the target. */
function parseSuffix(target: string): { path: string; line: string; column?: string } | null {
  const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(target);
  if (!match || !existsSync(match[1]!)) return null;
  return { path: match[1]!, line: match[2]!, ...(match[3] ? { column: match[3] } : {}) };
}

/** The arguments an editor takes for `target`, mirroring upstream's launch styles. */
export function editorArgs(editor: Editor, input: LaunchInput): string[] {
  const target = input.cwd;
  const isDirectory = existsSync(target) && statSync(target).isDirectory();
  const parsed =
    input.position === undefined
      ? parseSuffix(target)
      : input.position.line === undefined
        ? null
        : {
            path: target,
            line: String(input.position.line),
            ...(input.position.column === undefined ? {} : { column: String(input.position.column) }),
          };
  const positioned = parsed ? [parsed.path, parsed.line, ...(parsed.column ? [parsed.column] : [])].join(":") : target;
  const base = "baseArgs" in editor ? [...(editor.baseArgs as readonly string[])] : [];
  switch (editor.launchStyle) {
    case "direct-path":
      return [...base, positioned];
    case "goto":
      if (isDirectory) return [...base, "--new-window", target];
      return parsed ? [...base, "--goto", positioned] : [...base, target];
    case "line-column":
      if (!parsed) return [...base, target];
      return [
        ...base,
        ...(input.projectRoot === undefined ? [] : [input.projectRoot]),
        "--line",
        parsed.line,
        ...(parsed.column ? ["--column", String(Math.max(0, Number(parsed.column) - 1))] : []),
        parsed.path,
      ];
  }
}

export type Launch = (command: string, args: readonly string[]) => void;

const detached: Launch = (command, args) => {
  const child = spawn(command, [...args], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
};

export function editorHandlers(launch: Launch = detached): PlainHandlers {
  return {
    "shell.openInEditor": async (input: LaunchInput) => {
      const editor = EDITORS.find((candidate: Editor) => candidate.id === input.editor);
      if (!editor) throw new ExternalLauncherUnknownEditorError({ editor: input.editor });
      if (editor.commands === null) {
        const command = fileManagerCommand();
        if (!command) throw new ExternalLauncherUnsupportedEditorError({ editor: editor.id });
        // Reveal selects the item in its folder; macOS does it with `open -R`.
        const args = input.reveal && process.platform === "darwin" ? ["-R", input.cwd] : [input.cwd];
        launch(command, args);
        return;
      }
      const command = whichCommand(editor.commands);
      if (!command) {
        throw new ExternalLauncherCommandNotFoundError({ editor: editor.id, command: editor.commands[0] });
      }
      launch(command, editorArgs(editor, input));
    },
  };
}
