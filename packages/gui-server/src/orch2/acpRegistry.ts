// The ACP Registry (cdn.agentclientprotocol.com): search its agents, prepare one (download and
// check a release archive, or find npx / uvx for a package), and run registry instances
// (driver "acpRegistry") through the native ACP adapter. Behaves like T3 Code's catalog; plain
// fetch and the system tar instead of Effect.
import { GOAL_SLASH_COMMAND } from "./goals.ts";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { AcpRegistryOperationError } from "@openseek-gui/contracts";

const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const CACHE_MS = 60 * 60 * 1000;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const AGENT_ID = /^[a-z0-9][a-z0-9._-]*$/;

type Reason = ConstructorParameters<typeof AcpRegistryOperationError>[0]["reason"];
const fail = (reason: Reason, message: string): never => {
  throw new AcpRegistryOperationError({ reason, message });
};

interface BinaryTarget {
  readonly archive: string;
  readonly cmd: string;
  readonly args?: string[];
  readonly sha256?: string;
  readonly env?: Record<string, string>;
}

export interface RegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly authors?: string[];
  readonly license?: string;
  readonly website?: string;
  readonly repository?: string;
  readonly icon?: string;
  readonly distribution: {
    readonly binary?: Record<string, BinaryTarget>;
    readonly npx?: { package: string; args?: string[]; env?: Record<string, string> };
    readonly uvx?: { package: string; args?: string[]; env?: Record<string, string> };
  };
}

/** What a prepared agent runs. */
interface Prepared {
  readonly agentId: string;
  readonly version: string;
  readonly distribution: "binary" | "npx" | "uvx";
  readonly command: string[];
  /** The arguments after the executable, which an executable override keeps. */
  readonly args?: string[];
  readonly env?: Record<string, string>;
}

/** This machine as the registry names platforms. */
export function registryPlatform(platform = process.platform, arch = process.arch): string {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${os}-${cpu}`;
}

const clip = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : null);

function distributionOf(agent: RegistryAgent): "binary" | "npx" | "uvx" | null {
  if (agent.distribution.binary?.[registryPlatform()]) return "binary";
  if (agent.distribution.npx) return "npx";
  if (agent.distribution.uvx) return "uvx";
  return null;
}

export interface AcpRegistryOptions {
  /** Where prepared binaries live; ~/.openseek/acp-registry by default. */
  readonly root?: string;
  readonly fetch?: typeof fetch;
  /** Finds a command on PATH (npx, uvx). */
  readonly which?: (name: string) => string | null;
}

export class AcpRegistry {
  private cached: { at: number; agents: RegistryAgent[] } | null = null;
  readonly root: string;
  private readonly fetcher: typeof fetch;
  private readonly which: (name: string) => string | null;

  constructor(options: AcpRegistryOptions = {}) {
    this.root = options.root ?? join(homedir(), ".openseek", "acp-registry");
    this.fetcher = options.fetch ?? fetch;
    this.which = options.which ?? ((name) => Bun.which(name));
  }

  async agents(): Promise<RegistryAgent[]> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.agents;
    let body: { agents?: unknown };
    try {
      const response = await this.fetcher(REGISTRY_URL, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = (await response.json()) as { agents?: unknown };
    } catch {
      if (this.cached) return this.cached.agents;
      return fail("registry_unavailable", "The ACP Registry could not be reached. Check your connection and try again.");
    }
    const agents = (Array.isArray(body.agents) ? body.agents : []).filter(
      (agent): agent is RegistryAgent =>
        typeof agent === "object" &&
        agent !== null &&
        typeof (agent as RegistryAgent).id === "string" &&
        AGENT_ID.test((agent as RegistryAgent).id) &&
        typeof (agent as RegistryAgent).name === "string" &&
        typeof (agent as RegistryAgent).version === "string" &&
        typeof (agent as RegistryAgent).distribution === "object",
    );
    this.cached = { at: Date.now(), agents };
    return agents;
  }

  async search(input: { query: string; limit?: number }) {
    const words = input.query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    const agents = (await this.agents())
      .filter((agent) => distributionOf(agent) !== null)
      .filter((agent) => {
        const text = `${agent.id} ${agent.name} ${agent.description ?? ""} ${(agent.authors ?? []).join(" ")}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .slice(0, input.limit ?? 512)
      .map((agent) => {
        const distribution = distributionOf(agent)!;
        return {
          id: agent.id,
          name: agent.name.trim().slice(0, 160),
          version: agent.version.trim().slice(0, 128),
          description: clip(agent.description, 1024) ?? "",
          authors: (agent.authors ?? []).filter((a) => typeof a === "string").slice(0, 16).map((a) => a.slice(0, 256)),
          license: clip(agent.license, 128),
          website: clip(agent.website, 2048),
          repository: clip(agent.repository, 2048),
          icon: clip(agent.icon, 2048),
          distribution,
          integrity:
            distribution === "binary" && agent.distribution.binary?.[registryPlatform()]?.sha256 ? "sha256" : "registry",
        };
      });
    return { agents };
  }

  private async agent(agentId: string): Promise<RegistryAgent> {
    const agent = (await this.agents()).find((candidate) => candidate.id === agentId);
    return agent ?? fail("agent_not_found", `The ACP Registry has no agent ${agentId}.`);
  }

  private preparedPath(agentId: string) {
    return join(this.root, agentId, "prepared.json");
  }

  /** The prepared record of an agent, if it was prepared. */
  prepared(agentId: string): Prepared | null {
    if (!AGENT_ID.test(agentId)) return null;
    try {
      return JSON.parse(readFileSync(this.preparedPath(agentId), "utf8")) as Prepared;
    } catch {
      return null;
    }
  }

  async prepare(input: { agentId: string }) {
    const agent = await this.agent(input.agentId);
    const distribution = distributionOf(agent) ?? fail("unsupported_platform", `${agent.name} has no build for ${registryPlatform()}.`);
    let prepared: Prepared;
    if (distribution === "binary") {
      prepared = await this.download(agent, agent.distribution.binary![registryPlatform()]!);
    } else {
      const spec = agent.distribution[distribution]!;
      const runner = distribution === "npx" ? "npx" : "uvx";
      const path = this.which(runner);
      if (!path) {
        fail("runner_unavailable", `${agent.name} runs with ${runner}, which is not installed on this machine.`);
      }
      prepared = {
        agentId: agent.id,
        version: agent.version,
        distribution,
        command: [path!, ...(distribution === "npx" ? ["-y"] : []), spec.package, ...(spec.args ?? [])],
        args: spec.args ?? [],
        ...(spec.env ? { env: spec.env } : {}),
      };
    }
    mkdirSync(join(this.root, agent.id), { recursive: true });
    writeFileSync(this.preparedPath(agent.id), `${JSON.stringify(prepared, null, 2)}\n`);
    return { agentId: agent.id, version: agent.version, distribution, prepared: true as const };
  }

  private async download(agent: RegistryAgent, target: BinaryTarget): Promise<Prepared> {
    const url = URL.parse(target.archive);
    if (url?.protocol !== "https:") fail("download_failed", `${agent.name}'s archive is not an https link.`);
    const installDir = join(this.root, agent.id, agent.version);
    const existing = this.prepared(agent.id);
    if (existing?.version === agent.version && existing.distribution === "binary" && existsSync(existing.command[0]!)) {
      return existing;
    }
    let bytes: Uint8Array;
    try {
      const response = await this.fetcher(target.archive, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > MAX_ARCHIVE_BYTES) fail("archive_invalid", `${agent.name}'s archive is larger than 512 MB.`);
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof AcpRegistryOperationError) throw error;
      return fail("download_failed", `Could not download ${agent.name}. Check your connection and try again.`);
    }
    if (bytes.byteLength > MAX_ARCHIVE_BYTES) fail("archive_invalid", `${agent.name}'s archive is larger than 512 MB.`);
    if (target.sha256 && createHash("sha256").update(bytes).digest("hex") !== target.sha256.toLowerCase()) {
      fail("checksum_mismatch", `${agent.name}'s download does not match the registry's checksum.`);
    }
    const staging = `${installDir}.partial`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const name = /\.zip$/iu.test(url!.pathname) ? "agent.zip" : /\.(?:tar\.bz2|tbz2)$/iu.test(url!.pathname) ? "agent.tar.bz2" : "agent.tar.gz";
    const archive = join(staging, name);
    writeFileSync(archive, bytes);
    // bsdtar reads zip and tar alike; list first so no entry escapes the folder.
    const listing = Bun.spawnSync(["tar", "-tf", archive]);
    const entries = listing.stdout.toString().split("\n").filter(Boolean);
    if (listing.exitCode !== 0 || entries.some((entry) => entry.startsWith("/") || entry.split("/").includes(".."))) {
      rmSync(staging, { recursive: true, force: true });
      fail("archive_invalid", `${agent.name}'s archive could not be read safely.`);
    }
    const extract = Bun.spawnSync(["tar", "-xf", archive, "-C", staging]);
    rmSync(archive, { force: true });
    if (extract.exitCode !== 0) {
      rmSync(staging, { recursive: true, force: true });
      fail("archive_invalid", `${agent.name}'s archive could not be unpacked.`);
    }
    rmSync(installDir, { recursive: true, force: true });
    mkdirSync(dirname(installDir), { recursive: true });
    renameSync(staging, installDir);
    const command = resolve(installDir, target.cmd);
    const real = existsSync(command) ? realpathSync(command) : null;
    if (!real || !(real === realpathSync(installDir) || real.startsWith(realpathSync(installDir) + sep)) || !statSync(real).isFile()) {
      rmSync(installDir, { recursive: true, force: true });
      fail("archive_invalid", `${agent.name}'s archive does not contain ${target.cmd}.`);
    }
    chmodSync(command, 0o755);
    return {
      agentId: agent.id,
      version: agent.version,
      distribution: "binary",
      command: [command, ...(target.args ?? [])],
      args: target.args ?? [],
      ...(target.env ? { env: target.env } : {}),
    };
  }

  uninstallManagedBinary(input: { agentId: string }) {
    if (!AGENT_ID.test(input.agentId)) return { agentId: input.agentId, removed: false };
    const dir = join(this.root, input.agentId);
    const removed = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    return { agentId: input.agentId, removed };
  }

  /** What a registry instance runs: a prepared agent, or a command the person entered. */
  commandFor(config: unknown): { command: string[]; env?: Record<string, string> } | null {
    const c = (config ?? {}) as { agentId?: unknown; source?: unknown; commandPath?: unknown; commandArgs?: unknown };
    if (c.source === "local" && typeof c.commandPath === "string" && c.commandPath.trim()) {
      const args = Array.isArray(c.commandArgs) ? c.commandArgs.filter((a): a is string => typeof a === "string") : [];
      return { command: [c.commandPath.trim(), ...args] };
    }
    const override = typeof c.commandPath === "string" && c.commandPath.trim() ? c.commandPath.trim() : null;
    const prepared = typeof c.agentId === "string" ? this.prepared(c.agentId) : null;
    // An executable override keeps the registry's arguments.
    if (override) return { command: [override, ...(prepared?.args ?? [])] };
    return prepared ? { command: prepared.command, ...(prepared.env ? { env: prepared.env } : {}) } : null;
  }
}

/** The ACP agent name a registry instance runs under (the adapter's name rule). */
export function registryAgentName(instanceId: string): string {
  const slug = instanceId.toLowerCase().replace(/[^a-z0-9_-]/gu, "-");
  return `r-${slug}`.slice(0, 32);
}

/**
 * Writes the ACP agents file the native adapter reads: the user's own entries
 * (~/.openseek/acp-agents.json) plus one per registry instance. Returns its path.
 */
export function writeAgentsFile(
  path: string,
  instances: ReadonlyArray<{ instanceId: string; command: string[] }>,
  userFile = join(homedir(), ".openseek", "acp-agents.json"),
): string {
  let own: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(userFile, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) own = parsed as Record<string, unknown>;
  } catch {
    own = {};
  }
  const entries = { ...own };
  for (const instance of instances) entries[registryAgentName(instance.instanceId)] = { command: instance.command };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
  return path;
}

type Instances = Record<string, { driver?: string; enabled?: boolean; displayName?: string; config?: unknown } | undefined>;

/** The provider instances that run a registry agent or an ACP command the person entered. */
export function registryInstances(instances: Instances | undefined) {
  return Object.entries(instances ?? {}).flatMap(([instanceId, instance]) =>
    instance?.driver === "acpRegistry" ? [{ instanceId, instance }] : [],
  );
}

/** Provider snapshots for registry instances: ready when their command can run. */
export function registryProviderSnapshots(instances: Instances | undefined, registry: AcpRegistry): Record<string, unknown>[] {
  const checkedAt = new Date().toISOString();
  return registryInstances(instances).map(({ instanceId, instance }) => {
    const config = (instance.config ?? {}) as { agentId?: string; registryIconUrl?: string };
    const command = registry.commandFor(instance.config);
    const runnable = command !== null && (command.command[0]!.includes("/") ? existsSync(command.command[0]!) : Bun.which(command.command[0]!) !== null);
    const enabled = instance.enabled !== false;
    const prepared = typeof config.agentId === "string" ? registry.prepared(config.agentId) : null;
    return {
      instanceId,
      driver: "acpRegistry",
      displayName: instance.displayName ?? config.agentId ?? instanceId,
      enabled,
      installed: runnable,
      version: prepared?.version ?? null,
      status: !enabled ? "disabled" : runnable ? "ready" : "error",
      auth: { status: "unknown" },
      checkedAt,
      ...(runnable
        ? {}
        : {
            message:
              command === null
                ? "Prepare this agent again from Add provider → ACP Registry."
                : `${command.command[0]} was not found on this machine.`,
            availability: "unavailable",
            unavailableReason: "The agent's command is not available.",
          }),
      setup: { canAuthenticate: false, canInstall: false },
      models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      slashCommands: [GOAL_SLASH_COMMAND],
      skills: [],
    };
  });
}
