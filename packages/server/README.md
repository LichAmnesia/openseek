# @openseek/server

HTTP/SSE headless API (Hono + Bun adapter). Threads run real agent turns; the contract is in [docs/RUNTIME_API.md](../../docs/RUNTIME_API.md). The CLI passes the provider and tools in through `ServerConfig.agent` (`packages/cli/src/serve.ts`).
## Layer rule

This package may import from:
- packages/core (always allowed)
- (other packages: see ARCHITECTURE.md)

This package may NOT import from:
- packages/cli, packages/tui (they are upstream)

## Tests

```bash
bun test packages/server
```
