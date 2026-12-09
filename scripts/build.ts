#!/usr/bin/env bun
// Build the openseek CLI bundle.
//
// Why a script (vs. plain `bun build`): we need to register
// @opentui/solid's bun plugin during bundling so that
//   1. .tsx files are transformed by babel-preset-solid (universal generate,
//      moduleName: "@opentui/solid"), and
//   2. solid-js/dist/server.js gets rewritten to solid-js/dist/solid.js —
//      otherwise bun resolves the "node" export condition and bakes the SSR
//      stubs into the bundle, which makes the TUI crash inside createMemo.
//
// `bun build` (the CLI) doesn't accept --plugin flags, so the plugin must be
// applied via the JS API.

import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

import solidPlugin from "@opentui/solid/bun-plugin";
import { buildDefines } from "./build-meta.ts";

const result = await Bun.build({
  entrypoints: ["packages/cli/src/index.ts"],
  outdir: "dist",
  target: "bun",
  minify: true,
  // solid-js MUST be external. @opentui/* is also external, and @opentui/solid
  // creates its RendererContext using its own runtime copy of solid-js. If we
  // bundle solid-js, source files like interactive.ts get a *second* solid-js
  // instance and createSignal/useContext from the bundle no longer share state
  // with the renderer — components throw "No renderer found" on first effect.
  external: ["@opentui/*", "solid-js", "solid-js/*", "node:*"],
  plugins: [solidPlugin],
  // `openseek --version` identity, read by packages/cli/src/build-info.ts.
  define: buildDefines(),
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The GUI environment server (`openseek gui serve`) spawns this as a child process. It must
// ship next to the CLI bundle: the installed package carries only bin/ and dist/, and the
// packages/ tree is not part of it, so packages/cli/src/gui.ts falls back to dist/gui-server.js.
const serverResult = await Bun.build({
  entrypoints: ["packages/gui-server/src/rpc/dev.ts"],
  outfile: "dist/gui-server.js",
  target: "bun",
  minify: true,
});

if (!serverResult.success) {
  for (const log of serverResult.logs) console.error(log);
  process.exit(1);
}

// The built web app ships next to the bundle as dist/web; packages/cli/src/gui.ts serves it
// (--static-dir) and falls back to it when the repo tree is not present.
const webDist = join("packages", "gui", "web", "dist");
if (existsSync(join(webDist, "index.html"))) {
  // Replace rather than merge, so a removed upstream asset does not linger from an older build.
  await rm(join("dist", "web"), { recursive: true, force: true });
  await cp(webDist, join("dist", "web"), { recursive: true });
} else {
  console.warn(
    "[build] packages/gui/web/dist missing — run `bun run --cwd packages/gui/web build`; " +
      "the bundle will not carry the web app",
  );
}

for (const out of [...result.outputs, ...serverResult.outputs]) {
  console.log(`[build] ${out.path} (${(out.size / 1024).toFixed(1)} KB)`);
}
