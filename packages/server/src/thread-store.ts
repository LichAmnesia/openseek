// Thread persistence for the HTTP server (AGENT-RUNTIME.md C14). Default is a
// SQLite file so `serve --http` restarts keep threads; tests (and callers who
// want the old behavior) pass ":memory:".

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ThreadRecord } from "./types.ts";

export interface ThreadStore {
  get(id: string): ThreadRecord | undefined;
  save(t: ThreadRecord): void;
  delete(id: string): boolean;
}

export function defaultThreadsPath(): string {
  return process.env.OPENSEEK_THREADS_DB ?? join(homedir(), ".openseek", "threads.sqlite");
}

export function createThreadStore(path: string = defaultThreadsPath()): ThreadStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  const getQ = db.query("SELECT json FROM threads WHERE id = ?");
  const putQ = db.query(
    "INSERT INTO threads (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
  );
  const delQ = db.query("DELETE FROM threads WHERE id = ?");
  return {
    get(id) {
      const row = getQ.get(id) as { json: string } | null;
      return row ? (JSON.parse(row.json) as ThreadRecord) : undefined;
    },
    save(t) {
      putQ.run(t.id, JSON.stringify(t), Date.now());
    },
    delete(id) {
      return delQ.run(id).changes > 0;
    },
  };
}
