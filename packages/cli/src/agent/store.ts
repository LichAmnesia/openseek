// Agent run store (AGENT-RUNTIME.md C7): one SQLite file shared by the
// `openseek agent` CLI (reader/writer) and detached worker processes (writer).
// WAL + busy_timeout so a CLI `status` never blocks on a running worker.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type RunOutcome = "success" | "failure" | "partial" | "unknown";

export const TERMINAL: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

export interface RunRow {
  id: string;
  name: string | null;
  cwd: string;
  prompt: string;
  status: RunStatus;
  flags: string;
  pid: number | null;
  provider: string | null;
  model: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  ended_at: number | null;
  last_event_at: number | null;
  active_tool: string | null;
  result_json: string | null;
  outcome: RunOutcome | null;
  error: string | null;
  messages_json: string | null;
  turns: number;
  tokens_in: number;
  tokens_out: number;
  max_steps: number;
  timeout_ms: number;
  read_roots_json: string;
  write_roots_json: string;
  /** JSON RunPolicy (command rules + sandbox mode). */
  policy_json: string;
  /** Prompt tokens the provider reported for the run's latest model request; null until one reports usage. */
  last_prompt_tokens: number | null;
  /** Cumulative time waiting on the model server: request sent → first output, plus retry backoff. */
  model_wait_ms: number;
  /** JSON Record<string,string>: extra env for the worker process. */
  env_json: string;
}

/** Per-run safety knobs (AGENT-RUNTIME.md C15/C16). */
export interface RunPolicy {
  /** Built-in command rule ids to turn off, e.g. ["git-push"]. */
  allowRules?: string[];
  /** Opt-in command rule ids to turn on, e.g. ["no-delete"]. */
  enableRules?: string[];
  /** Extra denied command globs, e.g. ["docker *"]. */
  denyCommands?: string[];
  /** OS sandbox: auto (default) | require | off. */
  sandbox?: "auto" | "require" | "off";
  /** Globs relative to cwd: the only places under cwd this run may write (`**`, `*`, `?`; a plain path also covers what is under it). */
  writePaths?: string[];
  /** A review run: submit_result must carry findings. */
  findings?: boolean;
}

export function runPolicy(row: Pick<RunRow, "policy_json">): RunPolicy {
  try {
    return (JSON.parse(row.policy_json || "{}") as RunPolicy) ?? {};
  } catch {
    return {};
  }
}

export function runEnv(row: Pick<RunRow, "env_json">): Record<string, string> {
  try {
    return (JSON.parse(row.env_json || "{}") as Record<string, string>) ?? {};
  } catch {
    return {};
  }
}

export interface EventRow {
  run_id: string;
  seq: number;
  ts: number;
  kind: string;
  data_json: string;
}

export interface NewRun {
  cwd: string;
  prompt: string;
  name?: string;
  provider?: string;
  model?: string;
  maxSteps?: number;
  timeoutMs?: number;
  readRoots?: string[];
  writeRoots?: string[];
  policy?: RunPolicy;
  /** Extra env for the worker process (stored in plain text in the run row: no secrets). */
  env?: Record<string, string>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, name TEXT, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
  status TEXT NOT NULL, flags TEXT NOT NULL DEFAULT '', pid INTEGER,
  provider TEXT, model TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL,
  ended_at INTEGER, last_event_at INTEGER, active_tool TEXT,
  result_json TEXT, outcome TEXT, error TEXT, messages_json TEXT,
  turns INTEGER NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  max_steps INTEGER NOT NULL, timeout_ms INTEGER NOT NULL,
  read_roots_json TEXT NOT NULL DEFAULT '[]', write_roots_json TEXT NOT NULL DEFAULT '[]',
  policy_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS runs_name ON runs(name, created_at);
CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL,
  kind TEXT NOT NULL, data_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);`;

/**
 * Open-time pragmas + schema with a retry loop. When several processes open a
 * brand-new file at once, the WAL switch / CREATE TABLE can return SQLITE_BUSY
 * immediately (the busy handler does not cover that path), so retry with
 * jittered backoff for up to ~10 s.
 */
export function initSqlite(db: Database, schema: string): void {
  const deadline = Date.now() + 10_000;
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec("PRAGMA busy_timeout = 10000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(schema);
      return;
    } catch (e) {
      const busy = String((e as { code?: string })?.code ?? e).includes("SQLITE_BUSY");
      if (!busy || Date.now() > deadline) throw e;
      Bun.sleepSync(Math.min(200, 10 * 2 ** attempt) + Math.floor(Math.random() * 20));
    }
  }
}

/** Additive migration for stores created before a column existed (safe under concurrency). */
export function addColumn(db: Database, table: string, column: string, decl: string): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  } catch (e) {
    if (!String(e).includes("duplicate column")) throw e;
  }
}

export const DEFAULT_MAX_STEPS = 200;
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

export function defaultStorePath(): string {
  return process.env.OPENSEEK_AGENT_DB ?? join(homedir(), ".openseek", "agent.sqlite");
}

export function newRunId(now = Date.now()): string {
  const rand = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0");
  return `r_${now.toString(36)}${rand}`;
}

type Patch = Partial<Omit<RunRow, "id">>;

export class AgentStore {
  readonly db: Database;

  constructor(path: string = defaultStorePath()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    initSqlite(this.db, SCHEMA);
    addColumn(this.db, "runs", "policy_json", "TEXT NOT NULL DEFAULT '{}'");
    addColumn(this.db, "runs", "last_prompt_tokens", "INTEGER");
    addColumn(this.db, "runs", "model_wait_ms", "INTEGER NOT NULL DEFAULT 0");
    addColumn(this.db, "runs", "env_json", "TEXT NOT NULL DEFAULT '{}'");
  }

  close(): void {
    this.db.close();
  }

  createRun(input: NewRun, now = Date.now()): RunRow {
    const id = newRunId(now);
    this.db
      .query(
        `INSERT INTO runs (id, name, cwd, prompt, status, provider, model, created_at, updated_at,
           max_steps, timeout_ms, read_roots_json, write_roots_json, policy_json, env_json)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name ?? null,
        input.cwd,
        input.prompt,
        input.provider ?? null,
        input.model ?? null,
        now,
        now,
        input.maxSteps ?? DEFAULT_MAX_STEPS,
        input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        JSON.stringify(input.readRoots ?? []),
        JSON.stringify(input.writeRoots ?? []),
        JSON.stringify(input.policy ?? {}),
        JSON.stringify(input.env ?? {}),
      );
    this.appendEvent(id, "status", { status: "queued" }, now);
    const row = this.getRun(id);
    if (!row) throw new Error(`run ${id} vanished after insert`);
    return row;
  }

  getRun(id: string): RunRow | null {
    return (this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null) ?? null;
  }

  /** Resolve an id, or the newest run with that name. */
  findRun(idOrName: string): RunRow | null {
    return (
      this.getRun(idOrName) ??
      ((this.db
        .query("SELECT * FROM runs WHERE name = ? ORDER BY created_at DESC LIMIT 1")
        .get(idOrName) as RunRow | null) ??
        null)
    );
  }

  listRuns(limit = 20, includeEnded = true): RunRow[] {
    const where = includeEnded ? "" : "WHERE status IN ('queued','running')";
    return this.db
      .query(`SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as RunRow[];
  }

  updateRun(id: string, patch: Patch, now = Date.now()): void {
    const keys = Object.keys(patch) as (keyof Patch)[];
    const sets = keys.map((k) => `${k} = ?`).concat("updated_at = ?");
    const vals = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...vals, now, id);
  }

  appendEvent(runId: string, kind: string, data: unknown, now = Date.now()): number {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE run_id = ?")
        .get(runId) as { m: number };
      const seq = row.m + 1;
      this.db
        .query("INSERT INTO events (run_id, seq, ts, kind, data_json) VALUES (?, ?, ?, ?, ?)")
        .run(runId, seq, now, kind, JSON.stringify(data ?? null));
      this.db.query("UPDATE runs SET last_event_at = ?, updated_at = ? WHERE id = ?").run(now, now, runId);
      return seq;
    });
    // IMMEDIATE: take the write lock up front so busy_timeout applies; a
    // DEFERRED read→write upgrade fails instantly with SQLITE_BUSY when
    // several workers append at once.
    return tx.immediate();
  }

  lastEvent(runId: string): EventRow | null {
    return (this.db.query("SELECT * FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1").get(runId) as EventRow | null) ?? null;
  }

  events(runId: string, afterSeq = 0, limit = 1000): EventRow[] {
    return this.db
      .query("SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(runId, afterSeq, limit) as EventRow[];
  }
}
