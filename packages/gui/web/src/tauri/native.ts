// Typed wrappers over the OpenSeek Tauri shell's custom commands (F06). The shell
// registers these in src-tauri/src/native.rs; they are app commands, so the webview
// can call them without extra capability permissions. Argument keys are camelCase
// here; the `#[tauri::command]` macro maps them onto the Rust snake_case parameters.

import { invoke } from "@tauri-apps/api/core";

/** One file chosen in the native picker. `text` is empty unless the command read it. */
export interface GuiPickedFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly text: string;
}

/** Opens the native directory chooser; `null` when the user cancels. */
export async function pickDirectory(initialPath?: string | null): Promise<string | null> {
  return await invoke<string | null>("gui_pick_directory", initialPath ? { initialPath } : {});
}

/**
 * Opens the native file chooser. `extensions` are bare extensions without dots;
 * `includeText` reads picked files up to the shell's size cap into `text`.
 */
export async function pickFiles(input: {
  readonly initialPath?: string | null;
  readonly extensions?: readonly string[];
  readonly multiple: boolean;
  readonly includeText: boolean;
}): Promise<readonly GuiPickedFile[] | null> {
  return await invoke<GuiPickedFile[] | null>("gui_pick_files", {
    initialPath: input.initialPath ?? null,
    extensions: input.extensions === undefined ? null : [...input.extensions],
    multiple: input.multiple,
    includeText: input.includeText,
  });
}

/** Posts a system notification through the shell; `false` when the host refused. */
export async function showNotification(title: string, body: string): Promise<boolean> {
  return await invoke<boolean>("gui_show_notification", { title, body });
}

/**
 * Hands a URL to the OS: web links and the editor deep links the UI builds
 * (`vscode://file/…`, `zed://ssh/…`, `jetbrains://gateway/…`, `grokbot://app/…`).
 * The shell validates the URL against the same rules as the upstream Electron
 * shell; anything else — `file://`, bare paths, unknown schemes — is refused with
 * `false`. Opening files in editors and revealing in Finder goes through the
 * server's launchEditor RPC, never this command.
 */
export async function openUrl(url: string): Promise<boolean> {
  return await invoke<boolean>("gui_open_url", { url });
}
