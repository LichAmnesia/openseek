// Shared LSP types — surface used by tool + session integration.
// Design constraint: LSP probes are best-effort; never throw, never block.

export type LspSeverity = "error" | "warning" | "info";

export interface LspDiagnostic {
  /** Workspace-relative or absolute file path the diagnostic refers to. */
  file: string;
  /** 1-based line number (matches tsc output convention). */
  line: number;
  /** 1-based column number. */
  col: number;
  severity: LspSeverity;
  /** Human-readable message body. */
  message: string;
  /**
   * Optional source identifier — e.g. "tsc TS2304" or a future LSP server
   * name (rust-analyzer, pyright). Used for grouping in `formatDiagnostics`.
   */
  source?: string;
}

/**
 * Async probe over a single file. MUST resolve (never reject) — return an
 * empty array when the language server is unavailable, errors out, or the
 * file extension is unsupported.
 */
export type LspProbe = (filePath: string) => Promise<LspDiagnostic[]>;

/**
 * Router that dispatches a file path to the right probe based on extension.
 * Same best-effort contract: `probe` resolves to [] on unsupported / failed.
 */
export interface LspRouter {
  probe: LspProbe;
  /** Same probe, plus why it may be empty (not installed vs. really clean). */
  probeDetailed?: (filePath: string) => Promise<LspDetailedResult>;
}

export interface LspStatus {
  /** ok = the server answered; failed = it is on PATH but gave no usable answer. */
  state: "ok" | "not-installed" | "unsupported" | "failed";
  server?: string;
  /** How to install it. */
  hint?: string;
  /** Machine-ish failure reason, e.g. "timeout" / "server-exit". */
  detail?: string;
}

export interface LspDetailedResult {
  diagnostics: LspDiagnostic[];
  status: LspStatus;
}
