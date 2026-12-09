// @openseek/lsp — best-effort LSP probes for the session-loop edit/diagnose
// feedback (SPEC.md G3.4). tsc for JS/TS; pyright, gopls, rust-analyzer and
// clangd over stdio LSP when their binary is on PATH.

export const PACKAGE_NAME = "@openseek/lsp";

export type { LspDetailedResult, LspDiagnostic, LspProbe, LspRouter, LspSeverity, LspStatus } from "./types.ts";
export { tscProbe, type TscOpts } from "./tsc.ts";
export { createLspRouter, type LspRouterOpts } from "./router.ts";
export { formatDiagnostics } from "./format.ts";
export { runLspClient, type LspClientOpts, type LspClientOutcome, type LspClientResult } from "./client.ts";
export { LSP_SERVERS, resolveServerArgv, serverForExt, type LspServerCommand, type LspServerConfig } from "./servers.ts";
