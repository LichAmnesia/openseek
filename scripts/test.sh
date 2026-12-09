#!/usr/bin/env bash
set -euo pipefail

if command -v bun &> /dev/null; then
  # Bun-native tests everywhere (incl. packages/gui-server/tests). The vendored frontend
  # (packages/gui/**) runs its own suites via `vp test`, not bun test.
  bun test --path-ignore-patterns='packages/gui/**'
else
  echo "[test] bun not found — install from https://bun.sh" >&2
  exit 1
fi

# The vendored web app has its own suites (vite-plus); its unit project runs here so changes to
# packages/gui/** are covered by the gate. The browser project needs PLAYWRIGHT_BROWSERS_PATH
# and is run explicitly, not in verify.
if [[ -x packages/gui/web/node_modules/.bin/vp ]]; then
  (cd packages/gui/web && ./node_modules/.bin/vp test run --project unit)
else
  echo "[test] FAILING: packages/gui/web not installed — run \`bun install\`; its unit tests are required" >&2
  exit 1
fi
