// Extension-based LSP router: JS/TS → tsc probe, everything in LSP_SERVERS →
// a real language server over stdio. A server that is not on PATH is a normal
// outcome ([] plus a "not-installed" status), never an error.

import { type LspClientResult, runLspClient } from "./client.ts";
import { extOf, LSP_SERVERS, type LspServerConfig, resolveServerArgv, serverForExt, type WhichFn } from "./servers.ts";
import { tscProbe } from "./tsc.ts";
import type { LspDetailedResult, LspDiagnostic, LspProbe, LspRouter } from "./types.ts";

const TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

export interface LspRouterOpts {
  /** Override the default tsc probe — primarily for tests / DI. */
  tsc?: LspProbe;
  /** PATH lookup; default Bun.which. */
  which?: WhichFn;
  /** Server table; default LSP_SERVERS. */
  servers?: readonly LspServerConfig[];
  /** Override the stdio client — tests assert routing and argv without a binary. */
  runClient?: typeof runLspClient;
}

const defaultWhich: WhichFn = (bin) => Bun.which(bin);

export function createLspRouter(opts: LspRouterOpts = {}): LspRouter {
  const tsc = opts.tsc ?? tscProbe;
  const which = opts.which ?? defaultWhich;
  const servers = opts.servers ?? LSP_SERVERS;
  const runClient = opts.runClient ?? runLspClient;

  const probeDetailed = async (filePath: string): Promise<LspDetailedResult> => {
    const ext = extOf(filePath);
    if (TS_EXTS.has(ext)) {
      try {
        return { diagnostics: await tsc(filePath), status: { state: "ok", server: "tsc" } };
      } catch {
        return { diagnostics: [], status: { state: "failed", server: "tsc", detail: "probe threw" } };
      }
    }
    const server = serverForExt(ext, servers);
    if (!server) return { diagnostics: [], status: { state: "unsupported" } };
    const argv = resolveServerArgv(server, which);
    if (!argv) {
      return { diagnostics: [], status: { state: "not-installed", server: server.id, hint: server.installHint } };
    }
    let r: LspClientResult;
    try {
      r = await runClient({
        argv,
        filePath,
        languageId: server.languageId(ext),
        rootMarkers: server.rootMarkers,
        source: server.id,
        timeoutMs: server.timeoutMs,
        settleMs: server.settleMs,
      });
    } catch {
      return { diagnostics: [], status: { state: "failed", server: server.id, detail: "probe threw" } };
    }
    if (r.outcome === "ok") return { diagnostics: r.diagnostics, status: { state: "ok", server: server.id } };
    return { diagnostics: r.diagnostics, status: { state: "failed", server: server.id, detail: r.outcome, hint: server.installHint } };
  };

  return {
    probeDetailed,
    async probe(filePath: string): Promise<LspDiagnostic[]> {
      return (await probeDetailed(filePath)).diagnostics;
    },
  };
}
