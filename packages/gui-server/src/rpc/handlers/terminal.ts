// terminal.* over Bun's built-in PTY: one shell per (thread, terminal), output kept as a
// bounded history so a reattaching client replays the screen, then live output events.
import { statSync } from "node:fs";
import { homedir } from "node:os";

import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  retainedTerminalHistory,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalNotRunningError,
  TerminalSessionLookupError,
} from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";

type Json = Record<string, unknown>;
type Status = "starting" | "running" | "exited" | "error";

interface PtyTerminal {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface Session {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: Status;
  pid: number | null;
  exitCode: number | null;
  exitSignal: number | null;
  history: string;
  sequence: number;
  generation: string;
  cols: number;
  rows: number;
  updatedAt: string;
  proc?: ReturnType<typeof Bun.spawn>;
  terminal?: PtyTerminal;
  listeners: Set<(event: Json) => void>;
}

const key = (threadId: string, terminalId: string) => `${threadId}\u0000${terminalId}`;
const now = () => new Date().toISOString();

export interface TerminalOptions {
  /** The shell to run; defaults to $SHELL. */
  readonly shell?: readonly string[];
  readonly maxHistoryBytes?: number;
}

export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private readonly metadataListeners = new Set<(event: Json) => void>();
  private readonly decoder = new TextDecoder();

  constructor(private readonly options: TerminalOptions = {}) {}

  private summary(session: Session): Json {
    return {
      threadId: session.threadId,
      terminalId: session.terminalId,
      cwd: session.cwd,
      worktreePath: session.worktreePath,
      status: session.status,
      pid: session.pid,
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      hasRunningSubprocess: false,
      label: session.cwd.split("/").filter(Boolean).at(-1) ?? "terminal",
      updatedAt: session.updatedAt,
    };
  }

  snapshot(session: Session, maxHistoryBytes?: number): Json {
    return {
      threadId: session.threadId,
      terminalId: session.terminalId,
      cwd: session.cwd,
      worktreePath: session.worktreePath,
      status: session.status,
      pid: session.pid,
      history:
        maxHistoryBytes === undefined
          ? session.history
          : retainedTerminalHistory(session.history, maxHistoryBytes),
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      label: this.summary(session).label,
      updatedAt: session.updatedAt,
      sequence: session.sequence,
      sessionGeneration: session.generation,
      cols: session.cols,
      rows: session.rows,
    };
  }

  private emit(session: Session, event: Json): void {
    for (const listener of session.listeners) listener(event);
  }

  private emitMetadata(event: Json): void {
    for (const listener of this.metadataListeners) listener(event);
  }

  get(threadId: string, terminalId: string): Session | undefined {
    return this.sessions.get(key(threadId, terminalId));
  }

  require(threadId: string, terminalId: string): Session {
    const session = this.get(threadId, terminalId);
    if (!session) throw new TerminalSessionLookupError({ threadId, terminalId });
    return session;
  }

  open(input: {
    threadId: string;
    terminalId: string;
    cwd: string;
    worktreePath?: string | null;
    cols?: number;
    rows?: number;
    env?: Record<string, string>;
  }): Session {
    const existing = this.get(input.threadId, input.terminalId);
    if (existing && existing.status === "running") return existing;
    const cwd = input.cwd.startsWith("~/") ? `${homedir()}${input.cwd.slice(1)}` : input.cwd;
    let info: ReturnType<typeof statSync> | undefined;
    try {
      info = statSync(cwd);
    } catch {
      throw new TerminalCwdNotFoundError({ cwd });
    }
    if (!info.isDirectory()) throw new TerminalCwdNotDirectoryError({ cwd });

    const session: Session = existing ?? {
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd,
      worktreePath: input.worktreePath ?? null,
      status: "starting",
      pid: null,
      exitCode: null,
      exitSignal: null,
      history: "",
      sequence: 0,
      generation: crypto.randomUUID(),
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      updatedAt: now(),
      listeners: new Set(),
    };
    if (existing) {
      session.generation = crypto.randomUUID();
      session.exitCode = null;
      session.exitSignal = null;
    }
    this.sessions.set(key(session.threadId, session.terminalId), session);
    const maxBytes = this.options.maxHistoryBytes ?? DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
    const shell = this.options.shell ?? [Bun.env.SHELL || "/bin/zsh", "-l"];
    const proc = Bun.spawn([...shell], {
      cwd,
      env: { ...process.env, ...input.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: {
        cols: session.cols,
        rows: session.rows,
        data: (_terminal: unknown, bytes: Uint8Array) => {
          const data = this.decoder.decode(bytes, { stream: true });
          if (data.length === 0) return;
          session.history = retainedTerminalHistory(session.history + data, maxBytes);
          session.sequence += 1;
          session.updatedAt = now();
          this.emit(session, {
            type: "output",
            threadId: session.threadId,
            terminalId: session.terminalId,
            sequence: session.sequence,
            data,
          });
        },
      },
    } as never) as ReturnType<typeof Bun.spawn> & { terminal: PtyTerminal };
    session.proc = proc;
    session.terminal = proc.terminal;
    session.pid = proc.pid;
    session.status = "running";
    session.updatedAt = now();
    void proc.exited.then((code) => {
      if (session.proc !== proc) return;
      session.status = "exited";
      session.exitCode = code;
      session.exitSignal = proc.signalCode ? 1 : null;
      session.updatedAt = now();
      this.emit(session, {
        type: "exited",
        threadId: session.threadId,
        terminalId: session.terminalId,
        exitCode: session.exitCode,
        exitSignal: session.exitSignal,
      });
      this.emitMetadata({ type: "upsert", terminal: this.summary(session) });
    });
    this.emitMetadata({ type: "upsert", terminal: this.summary(session) });
    return session;
  }

  write(threadId: string, terminalId: string, data: string): void {
    const session = this.require(threadId, terminalId);
    if (session.status !== "running" || !session.terminal) {
      throw new TerminalNotRunningError({ threadId, terminalId });
    }
    session.terminal.write(data);
  }

  resize(threadId: string, terminalId: string, cols: number, rows: number): void {
    const session = this.require(threadId, terminalId);
    session.cols = cols;
    session.rows = rows;
    if (session.status === "running") session.terminal?.resize(cols, rows);
  }

  clear(threadId: string, terminalId: string): void {
    const session = this.require(threadId, terminalId);
    session.history = "";
    session.sequence += 1;
    this.emit(session, { type: "cleared", threadId, terminalId, sequence: session.sequence });
  }

  close(threadId: string, terminalId?: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.threadId !== threadId) continue;
      if (terminalId !== undefined && session.terminalId !== terminalId) continue;
      this.sessions.delete(key(session.threadId, session.terminalId));
      const proc = session.proc;
      session.proc = undefined;
      try {
        session.terminal?.close();
      } catch {}
      proc?.kill();
      this.emit(session, { type: "closed", threadId, terminalId: session.terminalId });
      this.emitMetadata({ type: "remove", threadId, terminalId: session.terminalId });
    }
  }

  closeAll(): void {
    for (const threadId of new Set([...this.sessions.values()].map((s) => s.threadId))) {
      this.close(threadId);
    }
  }

  summaries(): Json[] {
    return [...this.sessions.values()].map((session) => this.summary(session));
  }

  onMetadata(listener: (event: Json) => void): () => void {
    this.metadataListeners.add(listener);
    return () => this.metadataListeners.delete(listener);
  }

  /** Snapshot first, then the session's live events. */
  stream(session: Session, signal: AbortSignal, maxHistoryBytes?: number): AsyncIterable<Json> {
    return pushStream<Json>(signal, (push) => {
      push({ type: "snapshot", snapshot: this.snapshot(session, maxHistoryBytes) });
      session.listeners.add(push);
      return () => session.listeners.delete(push);
    });
  }
}

export function terminalHandlers(manager: TerminalManager): PlainHandlers {
  return {
    "terminal.open": async (input: Parameters<TerminalManager["open"]>[0]) =>
      manager.snapshot(manager.open(input)),

    "terminal.attach": (
      input: Parameters<TerminalManager["open"]>[0] & {
        cwd?: string;
        maxHistoryBytes?: number;
        restartIfNotRunning?: boolean;
      },
      { signal },
    ) => {
      let session = manager.get(input.threadId, input.terminalId);
      const needsStart =
        !session || (session.status !== "running" && input.restartIfNotRunning === true);
      if (needsStart) {
        const cwd = input.cwd ?? session?.cwd;
        if (!cwd) {
          throw new TerminalSessionLookupError({
            threadId: input.threadId,
            terminalId: input.terminalId,
          });
        }
        session = manager.open({ ...input, cwd });
      }
      return manager.stream(session!, signal, input.maxHistoryBytes);
    },

    "terminal.observe": (
      input: { threadId: string; terminalId: string; maxHistoryBytes?: number },
      { signal },
    ) =>
      manager.stream(
        manager.require(input.threadId, input.terminalId),
        signal,
        input.maxHistoryBytes,
      ),

    "terminal.write": async (input: { threadId: string; terminalId: string; data: string }) => {
      if (input.data.length > 0) manager.write(input.threadId, input.terminalId, input.data);
    },

    "terminal.resize": async (input: {
      threadId: string;
      terminalId: string;
      cols: number;
      rows: number;
    }) => manager.resize(input.threadId, input.terminalId, input.cols, input.rows),

    "terminal.clear": async (input: { threadId: string; terminalId: string }) =>
      manager.clear(input.threadId, input.terminalId),

    "terminal.close": async (input: { threadId: string; terminalId?: string }) =>
      manager.close(input.threadId, input.terminalId),

    subscribeTerminalMetadata: (_payload, { signal }) =>
      pushStream<Json>(signal, (push) => {
        push({ type: "snapshot", terminals: manager.summaries() });
        return manager.onMetadata(push);
      }),
  } as PlainHandlers;
}
