// OS sandbox for agent workers (AGENT-RUNTIME.md C16).
//
// macOS: the whole worker process (and every child it spawns — bash, python,
// npm, …) runs under `sandbox-exec` with a Seatbelt profile that denies all
// file writes except the run's write roots, temp dirs, package caches and the
// worker's own state files, and denies reads of credential stores. Network and
// other reads stay open (the model lives on the LAN). This is the backstop for
// what the command policy (C15) cannot see: scripts, `python -c`, `$VAR` argv0.
//
// Linux: same policy through bubblewrap, see sandbox-linux.ts.
//
// Elsewhere (or when the backend cannot apply, e.g. already inside a sandbox,
// or user namespaces are blocked) mode "auto" runs unsandboxed and says so;
// "require" refuses.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writePathRegexSource } from "@openseek/session";
import { BWRAP, BWRAP_PROBE_ARGS, type BwrapFs, bwrapArgs, nodeBwrapFs, prepareBwrapDirs } from "./sandbox-linux.ts";

export type SandboxMode = "auto" | "require" | "off";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export interface SandboxSpec {
  /** Directories (recursively) the worker may write. */
  writeDirs: string[];
  /** Exact files the worker may write (plus their -wal/-shm/-journal siblings). */
  writeFiles: string[];
  /** Directories / files the worker may neither read nor write. */
  denyPaths: string[];
  /** macOS: regexes of what may be written under a cwd narrowed by writePaths. */
  writeRegexes?: string[];
  /** macOS: directories that may be created so a narrowed path can exist. */
  createDirs?: string[];
}

/** Resolve symlinks of the nearest existing ancestor (/tmp → /private/tmp) — Seatbelt matches real paths. */
export function realPath(p: string): string {
  const abs = resolve(p);
  let cur = abs;
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...tail);
  } catch {
    return abs;
  }
}

const CACHE_DIRS = [
  ".npm", ".cache", ".bun/install/cache", "Library/Caches", ".cargo/registry", ".cargo/git",
  "go/pkg/mod", ".gradle/caches", ".m2/repository", ".pnpm-store", "Library/pnpm", ".yarn",
  ".node-gyp", ".deno", ".rustup/tmp", "Library/Developer/Xcode/DerivedData",
];

// Not ~/.npmrc / ~/.pypirc: npm and pip read them on every run and fail hard on EPERM.
export const SECRET_PATHS = [".ssh", ".aws", ".gnupg", ".netrc", ".config/gh", ".docker/config.json", ".kube", "Library/Keychains"];

export interface SpecInput {
  cwd: string;
  writeRoots: string[];
  /** The agent store file (its -wal/-shm siblings are added). */
  dbPath: string;
  home?: string;
  extraWriteDirs?: string[];
  /** Narrow writes under cwd (RunPolicy.writePaths); an empty list means none. macOS only: bubblewrap cannot bind a path that does not exist yet. */
  writePaths?: string[];
  platform?: NodeJS.Platform;
}

export function buildSandboxSpec(input: SpecInput): SandboxSpec {
  const home = input.home ?? process.env.HOME ?? homedir();
  const openseek = join(home, ".openseek");
  const tmps = [tmpdir(), "/tmp", "/private/tmp", "/private/var/folders", process.env.TMPDIR].filter(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  const scoped = (input.platform ?? process.platform) === "darwin" && input.writePaths ? input.writePaths : null;
  const writeDirs = [
    ...(scoped ? [] : [input.cwd]),
    ...input.writeRoots,
    ...tmps,
    ...CACHE_DIRS.map((d) => join(home, d)),
    join(openseek, "logs"),
    ...(input.extraWriteDirs ?? []),
  ];
  const writeFiles = [input.dbPath, join(openseek, "tasks.sqlite"), join(openseek, "sync-cache.json")];
  return {
    writeDirs: [...new Set(writeDirs.map(realPath))],
    writeFiles: [...new Set(writeFiles.map(realPath))],
    denyPaths: SECRET_PATHS.map((p) => realPath(join(home, p))),
    ...(scoped ? scopedWrites(realPath(input.cwd), scoped) : {}),
  };
}

function scopedWrites(cwd: string, patterns: string[]): Pick<SandboxSpec, "writeRegexes" | "createDirs"> {
  const escaped = writePathRegexSource(cwd);
  const createDirs = new Set<string>();
  for (const p of patterns) {
    // Everything above the first wildcard may have to be created for the file tools' mkdir -p.
    const parts = p.replace(/\/+$/, "").split("/");
    const fixed = parts.slice(0, parts.findIndex((x) => /[*?]/.test(x)) + 1 || parts.length).filter((x) => !/[*?]/.test(x));
    for (let i = 1; i < fixed.length + (fixed.length === parts.length ? 0 : 1); i++) createDirs.add(join(cwd, ...fixed.slice(0, i)));
  }
  return { writeRegexes: patterns.map((p) => `^${escaped}/${writePathRegexSource(p)}(/.*)?$`), createDirs: [...createDirs] };
}

const q = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Seatbelt (SBPL) profile for a spec. Later rules win in SBPL, so denies come last. */
export function sandboxProfile(spec: SandboxSpec): string {
  const files = spec.writeFiles.flatMap((f) => [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]);
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath "/dev")${spec.writeDirs.map((d) => ` (subpath ${q(d)})`).join("")})`,
    files.length ? `(allow file-write* ${files.map((f) => `(literal ${q(f)})`).join(" ")})` : "",
    spec.writeRegexes?.length ? `(allow file-write* ${spec.writeRegexes.map((r) => `(regex ${q(r)})`).join(" ")})` : "",
    spec.createDirs?.length ? `(allow file-write-create ${spec.createDirs.map((d) => `(literal ${q(d)})`).join(" ")})` : "",
    spec.denyPaths.length
      ? `(deny file-read* file-write* ${spec.denyPaths.map((p) => `(subpath ${q(p)})`).join(" ")})`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

let probed: boolean | null = null;

/** Can this platform's backend apply a sandbox here? (Fails inside another sandbox or without user namespaces.) */
export function sandboxAvailable(): boolean {
  if (probed !== null) return probed;
  if (process.platform === "darwin" && existsSync(SANDBOX_EXEC)) {
    probed = spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeout: 5000 }).status === 0;
  } else if (process.platform === "linux") {
    probed = spawnSync(BWRAP, BWRAP_PROBE_ARGS, { timeout: 5000 }).status === 0;
  } else {
    probed = false;
  }
  return probed;
}

export interface Wrapped {
  argv: string[];
  sandboxed: boolean;
  /** Why it is not sandboxed (mode off / unavailable). */
  note?: string;
}

export interface WrapEnv {
  /** Which backend to build for. Default process.platform. */
  platform?: NodeJS.Platform;
  /** Filesystem seen by the Linux backend. */
  fs?: BwrapFs;
}

/** Prefix `argv` with the platform's sandbox per `mode`. Throws for "require" when unavailable. */
export function wrapSandbox(argv: string[], mode: SandboxMode, spec: SandboxSpec, available = sandboxAvailable(), env: WrapEnv = {}): Wrapped {
  if (mode === "off") return { argv, sandboxed: false, note: "sandbox off for this run" };
  const platform = env.platform ?? process.platform;
  const usable = available && (platform === "darwin" || platform === "linux");
  if (!usable) {
    const why = "no sandbox-exec (macOS) or working bwrap (Linux), or already inside a sandbox";
    if (mode === "require") throw new Error(`sandbox required but unavailable: ${why}`);
    return { argv, sandboxed: false, note: `sandbox unavailable (${why}); running with command policy only` };
  }
  if (platform === "linux") {
    const fs = env.fs ?? nodeBwrapFs;
    prepareBwrapDirs(spec, fs);
    return { argv: [BWRAP, ...bwrapArgs(spec, fs), ...argv], sandboxed: true };
  }
  return { argv: [SANDBOX_EXEC, "-p", sandboxProfile(spec), ...argv], sandboxed: true };
}
