// Compile the GUI environment server (packages/gui-server/src/rpc/dev.ts) into a standalone binary for the Tauri shell:
//   src-tauri/binaries/openseek-gui-server-<rust target triple>
// (tauri.conf.json `bundle.externalBin` expects the triple suffix.)
// Usage: bun scripts/build-sidecar.ts [--target <triple>] [--dry-run]
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const here = dirname(new URL(import.meta.url).pathname);
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const entry = join(repoRoot, "packages/gui-server/src/rpc/dev.ts");

/** Rust host triple, e.g. aarch64-apple-darwin. */
export function hostTriple(): string {
  const out = Bun.spawnSync(["rustc", "-vV"], { stdout: "pipe", stderr: "pipe" });
  const line = out.stdout
    .toString()
    .split("\n")
    .find((l) => l.startsWith("host: "));
  if (line) return line.slice("host: ".length).trim();
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  if (process.platform === "linux") return `${arch}-unknown-linux-gnu`;
  return `${arch}-pc-windows-msvc`;
}

/** Bun --compile target for a Rust triple. */
export function bunTarget(triple: string): string {
  const arch = triple.startsWith("aarch64") ? "arm64" : "x64";
  if (triple.includes("apple-darwin")) return `bun-darwin-${arch}`;
  if (triple.includes("linux")) return `bun-linux-${arch}`;
  return `bun-windows-${arch}`;
}

export function sidecarPath(triple: string): string {
  const ext = triple.includes("windows") ? ".exe" : "";
  return join(pkgRoot, "src-tauri/binaries", `openseek-gui-server-${triple}${ext}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--target");
  const triple = (ti >= 0 ? args[ti + 1] : undefined) ?? hostTriple();
  const out = sidecarPath(triple);
  const cmd = [
    "bun",
    "build",
    "--compile",
    "--minify",
    "--sourcemap",
    `--target=${bunTarget(triple)}`,
    entry,
    "--outfile",
    out,
  ];
  if (args.includes("--dry-run")) {
    console.log(cmd.join(" "));
    process.exit(0);
  }
  if (!existsSync(entry)) {
    console.error(`[build-sidecar] missing ${entry}`);
    process.exit(1);
  }
  mkdirSync(dirname(out), { recursive: true });
  const t0 = performance.now();
  const r = Bun.spawnSync(cmd, { cwd: repoRoot, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  const mb = (statSync(out).size / 1024 / 1024).toFixed(1);
  console.log(`[build-sidecar] ${out} (${mb} MB, ${Math.round(performance.now() - t0)} ms)`);
}
