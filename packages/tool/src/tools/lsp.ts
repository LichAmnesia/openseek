import {
  createLspRouter,
  formatDiagnostics,
  type LspDiagnostic,
  type LspRouter,
  type LspStatus,
} from "@openseek/lsp";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Tool, ToolResult } from "../types.ts";

const inputSchema = z.object({
  op: z
    .enum(["definition", "references", "hover", "diagnostics", "rename"])
    .describe("LSP operation to perform.")
    .default("diagnostics"),
  file: z.string().min(1).describe("Workspace-relative file path."),
  line: z.number().int().min(0).optional().describe("Zero-based line number."),
  col: z.number().int().min(0).optional().describe("Zero-based column number."),
  newName: z
    .string()
    .min(1)
    .optional()
    .describe("Required for op='rename': the replacement symbol name."),
});

type LspInput = z.infer<typeof inputSchema>;

// Module-level injector so tests / session integration can swap in a mock
// router without rebuilding the registry. Defaults to the real tsc-backed
// router built lazily on first use.
let activeRouter: LspRouter | null = null;
export function setLspRouter(router: LspRouter | null): void {
  activeRouter = router;
}
export function getLspRouter(): LspRouter {
  if (!activeRouter) activeRouter = createLspRouter();
  return activeRouter;
}

/** An empty result must not read as "clean" when no server actually looked at the file. */
function emptyNote(file: string, status: LspStatus | undefined): string {
  if (status?.state === "not-installed") {
    return `[lsp] ${status.server} is not installed, so ${file} was not checked. Install: ${status.hint}`;
  }
  if (status?.state === "unsupported") return `[lsp] no language server for ${file}; it was not checked`;
  if (status?.state === "failed") {
    return `[lsp] ${status.server} gave no answer for ${file} (${status.detail}), so it was not checked${status.hint ? `. Check the install: ${status.hint}` : ""}`;
  }
  return `[lsp] no diagnostics for ${file}`;
}

const lsp: Tool<typeof inputSchema> = {
  name: "lsp",
  description:
    "Talk to the workspace's language servers. op='diagnostics' works for JS/TS (tsc), Python (pyright), Go (gopls), Rust (rust-analyzer) and C/C++ (clangd) when the server is installed; hover / definition / references / rename remain stubbed.",
  inputSchema,
  permission: "auto",
  async call(input: LspInput, ctx): Promise<ToolResult> {
    if (input.op === "diagnostics") {
      const router = getLspRouter();
      let diags: LspDiagnostic[] = [];
      let status: LspStatus | undefined;
      // Workers keep the process cwd elsewhere, so relative paths resolve against the tool's cwd.
      const path = isAbsolute(input.file) ? input.file : join(ctx.cwd, input.file);
      try {
        if (router.probeDetailed) {
          const r = await router.probeDetailed(path);
          diags = r.diagnostics;
          status = r.status;
        } else {
          diags = await router.probe(path);
        }
      } catch (err) {
        ctx.log.warn("lsp probe threw — best-effort fallback", { err: String(err) });
        diags = [];
      }
      if (diags.length === 0) {
        return { kind: "text", text: emptyNote(input.file, status) };
      }
      return { kind: "text", text: formatDiagnostics(diags) };
    }

    // Stubs for hover / definition / references / rename — v0.4 work.
    if (input.op === "rename" && !input.newName) {
      return { kind: "error", message: "lsp rename requires newName" };
    }
    const pos =
      input.line !== undefined && input.col !== undefined
        ? `:${input.line}:${input.col}`
        : "";
    ctx.log.info("lsp [stub]", { op: input.op, file: input.file });
    const renameNote = input.op === "rename" ? ` newName=${input.newName}` : "";
    return {
      kind: "text",
      text: `[stub] [lsp ${input.op} at ${input.file}${pos}${renameNote} — not yet implemented (v0.4)]`,
    };
  },
};

export default lsp;
