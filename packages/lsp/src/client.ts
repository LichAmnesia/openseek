// Minimal stdio LSP client for one-shot diagnostics: spawn the server, open one
// file, collect textDocument/publishDiagnostics until it goes quiet, kill it.
// Same contract as tsc.ts: spawned per probe, no daemon to manage, never throws.
//
// "Quiet" = at least one publish for our file, no $/progress token still open,
// and nothing new for settleMs. Servers publish an empty list first and the real
// one after indexing, so the first publish alone is not an answer; a clean file
// must still return before the hard timeout.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LspDiagnostic, LspSeverity } from "./types.ts";

export type LspClientOutcome = "ok" | "timeout" | "server-exit" | "spawn-failed" | "no-file";

export interface LspClientResult {
  diagnostics: LspDiagnostic[];
  outcome: LspClientOutcome;
}

export interface LspClientOpts {
  argv: string[];
  filePath: string;
  languageId: string;
  rootMarkers: readonly string[];
  source: string;
  timeoutMs: number;
  settleMs: number;
}

interface RawDiagnostic {
  range?: { start?: { line?: number; character?: number } };
  severity?: number;
  message?: string;
  source?: string;
  code?: string | number | { value?: string | number };
}

/** Wire severity 1=error 2=warning 3=info 4=hint (absent is read as error by LSP clients). */
function severityOf(n: number | undefined): LspSeverity {
  if (n === 2) return "warning";
  if (n === 3 || n === 4) return "info";
  return "error";
}

export function toDiagnostic(file: string, raw: RawDiagnostic, fallbackSource: string): LspDiagnostic {
  const code = typeof raw.code === "object" ? raw.code?.value : raw.code;
  const src = raw.source ?? fallbackSource;
  return {
    file,
    line: (raw.range?.start?.line ?? 0) + 1,
    col: (raw.range?.start?.character ?? 0) + 1,
    severity: severityOf(raw.severity),
    message: raw.message ?? "",
    source: code === undefined || code === "" ? src : `${src} ${code}`,
  };
}

/** Nearest ancestor with a marker; the file's own directory when there is none. */
export function findRoot(filePath: string, markers: readonly string[]): string {
  const start = dirname(filePath);
  let cur = start;
  for (;;) {
    if (markers.some((m) => existsSync(join(cur, m)))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return start;
    cur = parent;
  }
}

function frame(msg: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...(msg as object) }), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** Incremental Content-Length framing; byte counts, so multi-byte bodies split safely. */
export function createFrameParser(onMessage: (msg: Record<string, unknown>) => void): (chunk: Uint8Array) => void {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, headerEnd).toString("ascii"));
      if (!m?.[1]) {
        buf = buf.subarray(headerEnd + 4); // Malformed header: drop it, keep reading.
        continue;
      }
      const start = headerEnd + 4;
      const len = Number.parseInt(m[1], 10);
      if (buf.length < start + len) return;
      const body = buf.subarray(start, start + len).toString("utf8");
      buf = buf.subarray(start + len);
      try {
        onMessage(JSON.parse(body) as Record<string, unknown>);
      } catch {
        // A garbled frame must not end the probe.
      }
    }
  };
}

function samePath(uri: unknown, real: string): boolean {
  if (typeof uri !== "string") return false;
  try {
    const p = fileURLToPath(uri);
    return p === real || realpathSync(p) === real;
  } catch {
    return false;
  }
}

export async function runLspClient(opts: LspClientOpts): Promise<LspClientResult> {
  let real: string;
  let text: string;
  try {
    real = realpathSync(opts.filePath);
    text = readFileSync(real, "utf8");
  } catch {
    return { diagnostics: [], outcome: "no-file" };
  }
  const rootDir = findRoot(real, opts.rootMarkers);
  const fileUri = pathToFileURL(real).href;

  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = Bun.spawn(opts.argv, { cwd: rootDir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  } catch {
    return { diagnostics: [], outcome: "spawn-failed" };
  }

  const send = (msg: unknown): void => {
    try {
      proc.stdin.write(frame(msg));
      void proc.stdin.flush();
    } catch {
      // Server gone: the exit watcher below settles the probe.
    }
  };

  return await new Promise<LspClientResult>((resolve) => {
    let latest: RawDiagnostic[] = [];
    let published = false;
    let lastActivity = Date.now();
    const progress = new Set<unknown>();
    let done = false;

    const finish = (outcome: LspClientOutcome): void => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(hardCap);
      // No shutdown handshake: nothing here is worth waiting for, the file is on disk.
      try {
        proc.kill();
      } catch {
        // Already gone.
      }
      resolve({ diagnostics: latest.map((d) => toDiagnostic(opts.filePath, d, opts.source)), outcome });
    };

    const poll = setInterval(() => {
      if (published && progress.size === 0 && Date.now() - lastActivity >= opts.settleMs) finish("ok");
    }, Math.min(50, Math.max(5, opts.settleMs)));
    const hardCap = setTimeout(() => finish("timeout"), opts.timeoutMs);

    const onMessage = (msg: Record<string, unknown>): void => {
      const method = typeof msg.method === "string" ? msg.method : undefined;
      if (method && msg.id !== undefined) {
        // Server-to-client request. Unanswered ones stall pyright and gopls.
        const params = msg.params as { items?: unknown[] } | undefined;
        const result = method === "workspace/configuration" ? (params?.items ?? []).map(() => null) : null;
        send({ id: msg.id, result });
        return;
      }
      if (msg.id === 1 && !method) {
        send({ method: "initialized", params: {} });
        send({ method: "textDocument/didOpen", params: { textDocument: { uri: fileUri, languageId: opts.languageId, version: 1, text } } });
        // rust-analyzer only runs cargo check on save.
        send({ method: "textDocument/didSave", params: { textDocument: { uri: fileUri } } });
        lastActivity = Date.now();
        return;
      }
      if (method === "$/progress") {
        const p = msg.params as { token?: unknown; value?: { kind?: string } } | undefined;
        if (p?.value?.kind === "begin") progress.add(p.token);
        else if (p?.value?.kind === "end") progress.delete(p.token);
        lastActivity = Date.now();
        return;
      }
      if (method === "textDocument/publishDiagnostics") {
        const p = msg.params as { uri?: unknown; diagnostics?: RawDiagnostic[] } | undefined;
        if (!samePath(p?.uri, real)) return;
        latest = p?.diagnostics ?? [];
        published = true;
        lastActivity = Date.now();
      }
    };

    const parse = createFrameParser(onMessage);
    void (async () => {
      try {
        for await (const chunk of proc.stdout) parse(chunk);
      } catch {
        // Treated the same as EOF.
      }
      await proc.exited;
      finish(published ? "ok" : "server-exit");
    })();

    send({
      id: 1,
      method: "initialize",
      params: {
        processId: process.pid,
        rootUri: pathToFileURL(rootDir).href,
        workspaceFolders: [{ uri: pathToFileURL(rootDir).href, name: "root" }],
        capabilities: {
          textDocument: { publishDiagnostics: { relatedInformation: false } },
          window: { workDoneProgress: true },
          workspace: { configuration: true, workspaceFolders: true },
        },
      },
    });
  });
}
