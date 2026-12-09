# @openseek/command

65 slash commands (/new, /sessions, /undo, /compact, /models, ...); see docs/SLASH-COMMANDS.md
## Layer rule

This package may import from:
- packages/core (always allowed)
- (other packages: see ARCHITECTURE.md)

This package may NOT import from:
- packages/cli, packages/tui (they are upstream)

## Tests

```bash
bun test packages/command
```
