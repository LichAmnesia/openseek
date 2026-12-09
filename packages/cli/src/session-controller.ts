// Session lifecycle for the interactive TUI: persistence, /sessions, /fork,
// /undo, /redo, /timeline, /export, /share. Takes a small host interface
// instead of Solid signals so it can be tested without a renderer.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { OpenSeekMessage } from "@openseek/provider";
import type { TranscriptMessage } from "@openseek/tui";
import { sessionToMarkdown } from "./session-markdown.ts";
import { newSessionId, type SessionStore, type StoredSession } from "./session-store.ts";
import type { TurnSnapshots } from "./turn-snapshot.ts";

export interface SessionHost {
  cwd: string;
  provider(): string;
  model(): string;
  rows(): TranscriptMessage[];
  setRows(rows: TranscriptMessage[]): void;
  /** Live wire history; the controller replaces its contents in place. */
  wire: OpenSeekMessage[];
  setDraft(text: string): void;
  setIdle(): void;
  /** Append a system row to the transcript. */
  note(text: string): void;
  isBusy(): boolean;
  display(): { thinking: boolean; details: boolean };
  scrollToRow?(rowId: string): void;
  copy?(text: string): boolean;
  openInEditor?(path: string): Promise<void>;
}

/** The slash-command surface; every method reports through host.note. */
export interface SessionOps {
  sessions(target?: string): void;
  fork(turn?: string): void;
  rename(title: string): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  timeline(turn?: string): void;
  exportTo(path?: string): Promise<void>;
  share(): void;
  unshare(): void;
  copyTranscript(): void;
}

export interface SessionController extends SessionOps {
  id(): string;
  title(): string;
  /** Call BEFORE the user row and wire message are appended. */
  beginTurn(text: string): TurnHandle;
  persist(): void;
  /** Rotate to a fresh session (/new, /clear). */
  reset(): void;
}

export interface TurnHandle {
  /** Snapshot the files; await this before the agent can touch them. */
  snapshot(): Promise<void>;
}

interface Turn {
  text: string;
  rows: TranscriptMessage[];
  wire: OpenSeekMessage[];
  tree: string | null;
}

interface UndoneTurn {
  turn: Turn;
  title: string;
  rows: TranscriptMessage[];
  wire: OpenSeekMessage[];
  tree: string | null;
}

const TITLE_MAX = 60;
const BUSY = "a turn is running — press Ctrl+C first";

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function ago(ts: number, now: number): string {
  const min = Math.floor((now - ts) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  if (min < 1440) return `${Math.floor(min / 60)}h ago`;
  return `${Math.floor(min / 1440)}d ago`;
}

export function createSessionController(
  host: SessionHost,
  deps: { store: SessionStore; snapshots: TurnSnapshots; sharedDir?: string },
): SessionController {
  const sharedDir = deps.sharedDir ?? join(dirname(deps.store.dir), "shared");
  let id = newSessionId();
  let title = "";
  let createdAt = Date.now();
  let sharedPath: string | undefined;
  // An empty session is only worth writing if it replaces a saved one (/undo).
  let onDisk = false;
  let turns: Turn[] = [];
  let undone: UndoneTurn[] = [];
  // Re-keys restored rows: routing's row ids restart with each process.
  let restoreCount = 0;

  const setWire = (next: readonly OpenSeekMessage[]): void => {
    host.wire.length = 0;
    host.wire.push(...next);
  };

  const persist = (): void => {
    if (host.wire.length === 0 && !onDisk) return;
    try {
      deps.store.save(record());
      onDisk = true;
    } catch (err) {
      host.note(`could not save session: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const record = (): StoredSession => ({
    id,
    title: title || "(untitled)",
    cwd: host.cwd,
    provider: host.provider(),
    model: host.model(),
    createdAt,
    updatedAt: Date.now(),
    wire: [...host.wire],
    rows: host.rows(),
    ...(sharedPath ? { sharedPath } : {}),
  });

  const markdown = (): string =>
    sessionToMarkdown(host.rows(), {
      title: title || "(untitled)",
      id,
      provider: host.provider(),
      model: host.model(),
      ...host.display(),
    });

  const hasContent = (): boolean => host.rows().some((r) => r.kind === "user");
  const userRows = (): TranscriptMessage[] => host.rows().filter((r) => r.kind === "user");

  const activate = (s: Pick<StoredSession, "id" | "title" | "createdAt" | "wire" | "rows" | "sharedPath">): void => {
    id = s.id;
    title = s.title === "(untitled)" ? "" : s.title;
    createdAt = s.createdAt;
    sharedPath = s.sharedPath;
    onDisk = false;
    turns = [];
    undone = [];
    restoreCount += 1;
    setWire(s.wire);
    host.setRows(s.rows.map((r, i) => ({ ...r, id: `s${restoreCount}-${i}` })));
    host.setIdle();
  };

  const savedSessions = (): StoredSession[] => deps.store.list(host.cwd).filter((s) => s.wire.length > 0);

  const listSessions = (): void => {
    const all = savedSessions();
    if (all.length === 0) {
      host.note(`no saved sessions for ${host.cwd} yet.`);
      return;
    }
    const now = Date.now();
    const lines = all.map((s, i) => {
      const mark = s.id === id ? "*" : " ";
      const n = String(i + 1).padStart(2);
      return `${mark}${n}. ${oneLine(s.title, TITLE_MAX)} · ${s.wire.length} msgs · ${ago(s.updatedAt, now)} · ${s.id}`;
    });
    host.note(`sessions:\n${lines.join("\n")}\n/sessions <n|id> to switch`);
  };

  const parseTurn = (raw: string, count: number): number | null => {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= count ? n : null;
  };

  return {
    id: () => id,
    title: () => title,
    persist,

    beginTurn(text) {
      const turn: Turn = { text, rows: host.rows(), wire: [...host.wire], tree: null };
      turns.push(turn);
      undone = [];
      if (!title) title = oneLine(text, TITLE_MAX);
      return {
        async snapshot() {
          turn.tree = await deps.snapshots.take();
        },
      };
    },

    reset() {
      id = newSessionId();
      title = "";
      createdAt = Date.now();
      sharedPath = undefined;
      onDisk = false;
      turns = [];
      undone = [];
    },

    sessions(target) {
      if (target === undefined) {
        listSessions();
        return;
      }
      if (host.isBusy()) {
        host.note(BUSY);
        return;
      }
      const all = savedSessions();
      const n = Number(target);
      const hit =
        (Number.isInteger(n) ? all[n - 1] : undefined) ??
        all.find((s) => s.id === target || s.id.startsWith(target)) ??
        deps.store.load(target);
      if (!hit) {
        host.note(`no session matches '${target}' — run /sessions to list them.`);
        return;
      }
      if (hit.id === id) {
        host.note(`already on session ${id}.`);
        return;
      }
      persist();
      activate(hit);
      onDisk = true;
      host.note(`resumed: ${oneLine(hit.title, TITLE_MAX)} (${hit.id}, was on ${hit.provider}/${hit.model})`);
    },

    fork(turn) {
      if (host.isBusy()) {
        host.note(BUSY);
        return;
      }
      if (!hasContent()) {
        host.note("nothing to fork yet.");
        return;
      }
      let rows = host.rows();
      let wire: OpenSeekMessage[] = [...host.wire];
      let draft = "";
      if (turn !== undefined) {
        const users = userRows();
        const n = parseTurn(turn, users.length);
        const wireUsers = wire.flatMap((m, i) => (m.role === "user" ? [i] : []));
        if (n === null) {
          host.note(`no message ${turn} — run /timeline to list them.`);
          return;
        }
        if (wireUsers.length !== users.length) {
          host.note("cannot fork from a message after /compact rewrote the history; use /fork alone.");
          return;
        }
        const row = users[n - 1];
        const rowIndex = rows.findIndex((r) => r === row);
        rows = rows.slice(0, rowIndex);
        wire = wire.slice(0, wireUsers[n - 1]);
        draft = row?.kind === "user" ? row.text : "";
      }
      persist();
      const forkTitle = `${title || "(untitled)"} (fork)`;
      activate({ id: newSessionId(), title: forkTitle, createdAt: Date.now(), wire, rows });
      persist();
      if (draft) host.setDraft(draft);
      host.note(`forked to ${id}: ${forkTitle}`);
    },

    rename(next) {
      title = oneLine(next, TITLE_MAX * 2);
      persist();
      host.note(`session renamed: ${title}`);
    },

    async undo() {
      if (host.isBusy()) {
        host.note(BUSY);
        return;
      }
      const turn = turns.pop();
      if (!turn) {
        host.note("nothing to undo in this session.");
        return;
      }
      const entry: UndoneTurn = { turn, title, rows: host.rows(), wire: [...host.wire], tree: null };
      let files = "conversation only: not a git repo";
      if (turn.tree) {
        try {
          const r = await deps.snapshots.restore(turn.tree);
          entry.tree = r.current;
          files = `${r.changed} file(s) reverted`;
        } catch (err) {
          turns.push(turn);
          host.note(`undo failed, nothing changed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      undone.push(entry);
      setWire(turn.wire);
      host.setRows(turn.rows);
      host.setIdle();
      host.setDraft(turn.text);
      if (turn.wire.length === 0) title = "";
      persist();
      host.note(`undid: ${oneLine(turn.text, TITLE_MAX)} (${files}). /redo restores it.`);
    },

    async redo() {
      if (host.isBusy()) {
        host.note(BUSY);
        return;
      }
      const entry = undone.pop();
      if (!entry) {
        host.note("nothing to redo.");
        return;
      }
      let files = "conversation only";
      if (entry.tree) {
        try {
          files = `${(await deps.snapshots.restore(entry.tree)).changed} file(s) restored`;
        } catch (err) {
          undone.push(entry);
          host.note(`redo failed, nothing changed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      turns.push(entry.turn);
      title = entry.title;
      setWire(entry.wire);
      host.setRows(entry.rows);
      host.setDraft("");
      persist();
      host.note(`redid: ${oneLine(entry.turn.text, TITLE_MAX)} (${files}).`);
    },

    timeline(turn) {
      const users = userRows();
      if (users.length === 0) {
        host.note("no messages yet.");
        return;
      }
      if (turn === undefined) {
        const lines = users.map((r, i) => `${String(i + 1).padStart(3)}. ${r.kind === "user" ? oneLine(r.text, TITLE_MAX) : ""}`);
        host.note(`timeline:\n${lines.join("\n")}\n/timeline <n> jumps, /fork <n> forks from there`);
        return;
      }
      const n = parseTurn(turn, users.length);
      const row = n === null ? undefined : users[n - 1];
      if (!row) {
        host.note(`no message ${turn} — run /timeline to list them.`);
        return;
      }
      // No note on success: a new row would snap the view back to the bottom.
      host.scrollToRow?.(row.id);
    },

    async exportTo(path) {
      if (!hasContent()) {
        host.note("nothing to export yet.");
        return;
      }
      const target = resolve(host.cwd, path ?? `session-${id}.md`);
      try {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, markdown());
      } catch (err) {
        host.note(`export failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      host.note(`exported to ${target}`);
      await host.openInEditor?.(target);
    },

    share() {
      if (!hasContent()) {
        host.note("nothing to share yet.");
        return;
      }
      const target = join(sharedDir, `${id}.md`);
      try {
        mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
        writeFileSync(target, markdown(), { mode: 0o600 });
      } catch (err) {
        host.note(`share failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      sharedPath = target;
      persist();
      const copied = host.copy?.(target) ? " (path copied to clipboard)" : "";
      host.note(`shared locally: ${target}${copied}\nNo cloud upload; send the file yourself. /unshare deletes it.`);
    },

    unshare() {
      if (!sharedPath) {
        host.note("this session is not shared.");
        return;
      }
      const path = sharedPath;
      try {
        if (existsSync(path)) rmSync(path);
      } catch (err) {
        host.note(`unshare failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      sharedPath = undefined;
      persist();
      host.note(`unshared: deleted ${path}`);
    },

    copyTranscript() {
      if (!hasContent()) {
        host.note("nothing to copy yet.");
        return;
      }
      const text = markdown();
      host.note(
        host.copy?.(text)
          ? `copied the transcript (${text.length} chars) to the clipboard via OSC52.`
          : "copy failed — terminal does not support OSC52 clipboard. Use /export instead.",
      );
    },
  };
}
