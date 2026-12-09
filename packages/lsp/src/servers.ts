// Language-server table: which binary serves which file extension. A probe
// spawns the first candidate found on PATH; none on PATH means "not installed"
// (a normal result, never an error — see router.ts).

export interface LspServerCommand {
  bin: string;
  args: string[];
}

export interface LspServerConfig {
  /** Name shown to the model / used as the diagnostic source fallback. */
  id: string;
  /** Lower-case extensions including the dot. */
  exts: readonly string[];
  /** LSP languageId sent in textDocument/didOpen. */
  languageId: (ext: string) => string;
  /** Tried in order; the first binary on PATH wins. */
  candidates: readonly LspServerCommand[];
  /** Nearest ancestor holding one of these becomes the workspace root. */
  rootMarkers: readonly string[];
  /** Hard cap for one probe: spawn + index + first diagnostics. */
  timeoutMs: number;
  /** Quiet time (no progress, no publish) that counts as "diagnostics settled". */
  settleMs: number;
  /** One line telling a human how to get the binary. */
  installHint: string;
}

const CXX_EXTS = new Set([".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"]);

export const LSP_SERVERS: readonly LspServerConfig[] = [
  {
    id: "pyright",
    exts: [".py", ".pyi"],
    languageId: () => "python",
    candidates: [
      { bin: "basedpyright-langserver", args: ["--stdio"] },
      { bin: "pyright-langserver", args: ["--stdio"] },
    ],
    rootMarkers: ["pyrightconfig.json", "pyproject.toml", "setup.py", ".git"],
    timeoutMs: 15_000,
    settleMs: 500,
    installHint: "npm i -g pyright (or: pip install basedpyright)",
  },
  {
    id: "gopls",
    exts: [".go"],
    languageId: () => "go",
    candidates: [{ bin: "gopls", args: ["serve"] }],
    rootMarkers: ["go.work", "go.mod", ".git"],
    timeoutMs: 20_000,
    settleMs: 800,
    installHint: "go install golang.org/x/tools/gopls@latest",
  },
  {
    id: "rust-analyzer",
    exts: [".rs"],
    languageId: () => "rust",
    candidates: [{ bin: "rust-analyzer", args: [] }],
    rootMarkers: ["Cargo.toml", ".git"],
    // Cold indexing is slow; a probe that times out degrades to whatever was published.
    timeoutMs: 30_000,
    settleMs: 1_500,
    installHint: "rustup component add rust-analyzer",
  },
  {
    id: "clangd",
    exts: [".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
    languageId: (ext) => (CXX_EXTS.has(ext) ? "cpp" : "c"),
    candidates: [{ bin: "clangd", args: ["--background-index=false", "--log=error"] }],
    rootMarkers: ["compile_commands.json", "compile_flags.txt", ".clangd", "CMakeLists.txt", ".git"],
    timeoutMs: 15_000,
    settleMs: 500,
    installHint: "install clangd (brew install llvm / pacman -S clang / apt install clangd)",
  },
];

export function extOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

export function serverForExt(ext: string, servers: readonly LspServerConfig[] = LSP_SERVERS): LspServerConfig | undefined {
  return servers.find((s) => s.exts.includes(ext));
}

export type WhichFn = (bin: string) => string | null;

/** First candidate on PATH as an argv, or null when the server is not installed. */
export function resolveServerArgv(server: LspServerConfig, which: WhichFn): string[] | null {
  for (const c of server.candidates) {
    const path = which(c.bin);
    if (path) return [path, ...c.args];
  }
  return null;
}
