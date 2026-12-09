// The two npm packages device support runs, pinned to upstream's versions: expo-device-hub (lists,
// boots and streams simulators and emulators) and agent-device (lets agents drive them). Each
// installs once into <baseDir>/tools/<name>/<version> through a staging folder, and only counts
// as installed once its entry file and a completion marker exist. After npm verified each
// tarball against the registry, the package's own integrity is checked against the one pinned
// here, so a changed registry entry fails the install instead of running.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ToolSpec {
  readonly name: string;
  readonly version: string;
  readonly entry: readonly string[];
  /** npm's dist.integrity for this exact version. */
  readonly integrity: string;
}

export const DEVICE_HUB: ToolSpec = {
  name: "expo-device-hub",
  version: "0.26.1",
  entry: ["dist", "server", "cli.mjs"],
  integrity: "sha512-TpGCGXt8iOpAI0JJ1kiMGiYjy9pc06LrytZDJx+toQF7qy/utTGUblCUgr5wLr8PN11fQ7c9ZSQzMqP5Ff7OOg==",
};

export const AGENT_DEVICE: ToolSpec = {
  name: "agent-device",
  version: "0.21.41",
  entry: ["bin", "agent-device.mjs"],
  integrity: "sha512-VQMYEXzcNBwCPLrWHDM0ic1pWD+GroWukj0jHCzS9zob9eeHSVYJTVSgydLaDn2c2aMH3NuCHr1vLvZ2Bgl7Uw==",
};

export interface ToolPaths {
  readonly installDir: string;
  readonly entryPath: string;
  readonly sentinelPath: string;
}

export function toolPaths(baseDir: string, spec: ToolSpec): ToolPaths {
  const installDir = join(baseDir, "tools", spec.name, spec.version);
  return {
    installDir,
    entryPath: join(installDir, "node_modules", spec.name, ...spec.entry),
    sentinelPath: join(installDir, ".install-complete"),
  };
}

export function isInstalled(baseDir: string, spec: ToolSpec): boolean {
  const paths = toolPaths(baseDir, spec);
  if (!existsSync(paths.entryPath) || !existsSync(paths.sentinelPath)) return false;
  return readFileSync(paths.sentinelPath, "utf8").trim() === spec.version;
}

/** Upstream's DeviceToolVersion for one tool. */
export function toolVersion(baseDir: string, spec: ToolSpec, running: string | null) {
  const directory = join(baseDir, "tools", spec.name);
  const installed = existsSync(directory)
    ? readdirSync(directory).filter((version) => {
        if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return false;
        return isInstalled(baseDir, { ...spec, version });
      })
    : [];
  return { requiredVersion: spec.version, installedVersions: installed.sort(), runningVersion: running };
}

export class ToolInstallError extends Error {
  constructor(
    readonly tool: string,
    readonly step: string,
    readonly reason?: "npm_not_found",
    readonly exitCode?: number,
  ) {
    super(
      reason === "npm_not_found"
        ? "Device support needs npm, which is not on the OpenSeek server's PATH. Install Node.js, restart OpenSeek, then retry."
        : `Installing ${tool} failed while ${step}${exitCode === undefined ? "" : ` (exit code ${exitCode})`}.`,
    );
  }
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const runCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

const installs = new Map<string, Promise<ToolPaths>>();

/** Installs `spec` unless it is already there; concurrent callers share one install. */
export function ensureTool(baseDir: string, spec: ToolSpec, run: CommandRunner = runCommand): Promise<ToolPaths> {
  const paths = toolPaths(baseDir, spec);
  if (isInstalled(baseDir, spec)) return Promise.resolve(paths);
  const key = paths.installDir;
  const pending = installs.get(key);
  if (pending) return pending;
  const install = installTool(baseDir, spec, run).finally(() => installs.delete(key));
  installs.set(key, install);
  return install;
}

async function installTool(baseDir: string, spec: ToolSpec, run: CommandRunner): Promise<ToolPaths> {
  const paths = toolPaths(baseDir, spec);
  const parent = join(baseDir, "tools", spec.name);
  rmSync(paths.installDir, { recursive: true, force: true });
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".staging-"));
  try {
    let result: Awaited<ReturnType<CommandRunner>>;
    try {
      result = await run(
        "npm",
        ["install", "--prefix", staging, "--no-fund", "--no-audit", `${spec.name}@${spec.version}`],
        { cwd: staging, timeoutMs: 10 * 60_000 },
      );
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw new ToolInstallError(spec.name, "running npm install", "npm_not_found");
      throw new ToolInstallError(spec.name, "running npm install");
    }
    if (result.code !== 0) throw new ToolInstallError(spec.name, "running npm install", undefined, result.code);
    const lock = JSON.parse(readFileSync(join(staging, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string; integrity?: string }>;
    };
    const locked = lock.packages?.[`node_modules/${spec.name}`];
    if (locked?.version !== spec.version || locked.integrity !== spec.integrity) {
      throw new ToolInstallError(spec.name, "checking the package's integrity");
    }
    if (!existsSync(join(staging, "node_modules", spec.name, ...spec.entry))) {
      throw new ToolInstallError(spec.name, "verifying the installed entry point");
    }
    writeFileSync(join(staging, ".install-complete"), `${spec.version}\n`);
    renameSync(staging, paths.installDir);
    return paths;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
