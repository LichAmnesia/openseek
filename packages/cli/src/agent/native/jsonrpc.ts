// Minimal JSON-RPC over newline-delimited stdio, for `codex app-server` (no "jsonrpc" field) and ACP agents
// ("jsonrpc": "2.0"). Server→client requests go to `onRequest`; anything it does not answer gets a method-not-found
// error so the agent never waits on us.

import type { AgentProc } from "./proc.ts";

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

export class RpcClient {
  private next = 1;
  private readonly waiting = new Map<
    number,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closed: Error | null = null;
  onNotification: (method: string, params: unknown) => void = () => undefined;
  /** Return the result for a server request, or undefined for "not handled". May be async. */
  onRequest: (method: string, params: unknown) => unknown | Promise<unknown> = () => undefined;

  constructor(
    private readonly proc: AgentProc,
    private readonly jsonrpc2: boolean,
  ) {
    proc.onLine((line) => this.receive(line));
    void proc.exited.then((code) =>
      this.fail(new Error(`agent process exited (code ${code})${tail(proc.stderrTail())}`)),
    );
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.waiting.delete(id);
              reject(
                new RpcError(method, undefined, `no answer in ${Math.round(timeoutMs / 1000)}s`),
              );
            }, timeoutMs)
          : null;
      this.waiting.set(id, {
        method,
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send(params === undefined ? { method } : { method, params });
  }

  private send(msg: RpcMessage): void {
    this.proc.write(`${JSON.stringify(this.jsonrpc2 ? { jsonrpc: "2.0", ...msg } : msg)}\n`);
  }

  private receive(line: string): void {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return; // agents may log non-JSON lines
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.method !== undefined && msg.id !== undefined) {
      void this.answer(msg.id, msg.method, msg.params);
      return;
    }
    if (msg.method !== undefined) {
      this.onNotification(msg.method, msg.params);
      return;
    }
    if (msg.error && (msg.id === null || msg.id === undefined)) {
      // An error the agent could not tie to a request (e.g. it could not parse ours): nothing will answer the
      // requests in flight, so fail them instead of waiting forever.
      this.fail(new RpcError("agent", msg.error.code, msg.error.message ?? "error"), false);
      return;
    }
    if (typeof msg.id !== "number") return;
    const w = this.waiting.get(msg.id);
    if (!w) return;
    this.waiting.delete(msg.id);
    if (msg.error) w.reject(new RpcError(w.method, msg.error.code, msg.error.message ?? "error"));
    else w.resolve(msg.result);
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.onRequest(method, params);
      if (result === undefined)
        this.send({
          id,
          error: { code: -32601, message: `${method} is not supported by this client` },
        });
      else this.send({ id, result });
    } catch (e) {
      this.send({ id, error: { code: -32603, message: (e as Error).message } });
    }
  }

  private fail(e: Error, close = true): void {
    if (close) this.closed = e;
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }
}

function tail(s: string): string {
  const t = s.trim();
  return t ? `: ${t.slice(-400)}` : "";
}
