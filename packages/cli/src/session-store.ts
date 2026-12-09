// On-disk sessions behind /sessions, /fork and /share: one JSON file per
// session. Interactive sessions used to live only in memory.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OpenSeekMessage } from "@openseek/provider";
import type { TranscriptMessage } from "@openseek/tui";

export interface StoredSession {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  wire: OpenSeekMessage[];
  rows: TranscriptMessage[];
  /** Local file written by /share, if any. */
  sharedPath?: string;
}

export interface SessionStore {
  dir: string;
  save(session: StoredSession): void;
  load(id: string): StoredSession | null;
  /** Sessions for `cwd`, most recently updated first. */
  list(cwd: string, limit?: number): StoredSession[];
}

export function defaultSessionsDir(): string {
  return process.env.OPENSEEK_SESSIONS_DIR ?? join(homedir(), ".openseek", "sessions");
}

/** Sortable, filename-safe id: `YYMMDD-HHMMSS-xxxx`. */
export function newSessionId(now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${p(now.getFullYear() % 100)}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
}

const SAFE_ID = /^[\w-]+$/;
/** Files parsed per list(), newest first, so a huge history stays fast. */
const LIST_SCAN_CAP = 300;

export function createSessionStore(dir: string = defaultSessionsDir()): SessionStore {
  const pathOf = (id: string): string => join(dir, `${id}.json`);
  const parse = (path: string): StoredSession | null => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as StoredSession;
    } catch {
      return null;
    }
  };
  return {
    dir,
    save(session) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = pathOf(session.id);
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
      renameSync(tmp, path);
      chmodSync(path, 0o600);
    },
    load(id) {
      if (!SAFE_ID.test(id) || !existsSync(pathOf(id))) return null;
      return parse(pathOf(id));
    },
    list(cwd, limit = 30) {
      if (!existsSync(dir)) return [];
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, LIST_SCAN_CAP);
      const out: StoredSession[] = [];
      for (const file of files) {
        const session = parse(file.path);
        if (session?.cwd === cwd) out.push(session);
        if (out.length >= limit) break;
      }
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    },
  };
}
