# @openseek/lsp

Best-effort diagnostics for one file. A probe never throws or blocks past its timeout.

| Files | Server (first on PATH) | Notes |
|---|---|---|
| `.ts .tsx .js .jsx .mjs .cjs` | `bun x tsc` | CLI, not LSP |
| `.py .pyi` | `basedpyright-langserver`, `pyright-langserver` | |
| `.go` | `gopls serve` | |
| `.rs` | `rust-analyzer` | 30 s cap: a cold crate can time out and return what was published so far |
| `.c .h .cpp .cc .cxx .hpp .hh .hxx` | `clangd` | |

Each probe spawns the server, opens the file, waits until diagnostics settle, then kills it (`client.ts`). There is no long-lived server, so each probe pays for a cold start.

`router.probeDetailed(file)` also reports why a result is empty: `ok`, `not-installed` (with an install hint), `unsupported`, or `failed` (on PATH but gave no answer, e.g. a rustup shim without the component). The `lsp` tool shows this to the model.

Only diagnostics are implemented. Hover, definition, references and rename are still stubs in the tool.
## Layer rule

This package may import from:
- packages/core (always allowed)
- (other packages: see ARCHITECTURE.md)

This package may NOT import from:
- packages/cli, packages/tui (they are upstream)

## Tests

```bash
bun test packages/lsp
```
