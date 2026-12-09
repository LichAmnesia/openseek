// Provider CLI updates, as T3 Code offers them (apps/server/src/provider/providerMaintenanceRunner.ts
// @962ed9cb, MIT): each installed CLI's version is compared with the vendor's latest release, an
// outdated one gets an Update button, and `server.updateProvider` runs the vendor's own updater.
import { ServerProviderUpdateError } from "@openseek-gui/contracts";
import { vendorCliInstallCommand } from "@openseek-gui/shared/vendorCliInstall";

import { pathWithVendorFolders } from "./providerInstall.ts";

type Json = Record<string, unknown>;

const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const OUTPUT_LIMIT = 10_000;

/** Where each CLI publishes its releases (the npm package its installer ships). */
const LATEST_URL: Record<string, string> = {
  claudeAgent: "https://registry.npmjs.org/@anthropic-ai/claude-code/latest",
  codex: "https://registry.npmjs.org/@openai/codex/latest",
};

export interface UpdateState {
  status: "idle" | "queued" | "running" | "succeeded" | "failed" | "unchanged";
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  output: string | null;
}

export interface ProviderUpdatesOptions {
  /** The installed CLI: its path and version (externalProviders.lookup). */
  lookup(instanceId: string): { driver: string; binary: string | null; version: string | null } | null;
  /** Re-probes the CLIs; resolves once their versions are known again. */
  refresh(): Promise<void>;
  /** Tells subscribers the provider list changed. */
  changed(): void;
  fetch?: typeof fetch;
  now?: () => number;
  /** The update command per driver; tests replace it. */
  command?(driver: string, binary: string): string | null;
}

/** `1.2.10` > `1.2.9`; prerelease tags are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The vendor's own updater: `claude update`; Codex and Antigravity re-run their install script. */
export function updateCommand(driver: string, binary: string): string | null {
  if (driver === "claudeAgent") return `${JSON.stringify(binary)} update`;
  if (driver === "codex" || driver === "antigravity") {
    return vendorCliInstallCommand(driver, process.platform === "win32" ? "windows" : "darwin");
  }
  return null;
}

export class ProviderUpdates {
  private readonly latest = new Map<string, { version: string | null; checkedAt: number }>();
  private readonly checking = new Map<string, Promise<void>>();
  private readonly updates = new Map<string, UpdateState>();
  private readonly now: () => number;

  constructor(private readonly options: ProviderUpdatesOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Starts a background check of each CLI's latest release when the last one is stale. */
  check(drivers: Iterable<string>): void {
    for (const driver of drivers) {
      const url = LATEST_URL[driver];
      if (!url || this.checking.has(driver)) continue;
      const known = this.latest.get(driver);
      if (known && this.now() - known.checkedAt < CHECK_TTL_MS) continue;
      const run = (async () => {
        let version: string | null = null;
        try {
          const response = await (this.options.fetch ?? fetch)(url, { signal: AbortSignal.timeout(10_000) });
          if (response.ok) {
            const body = (await response.json()) as { version?: unknown };
            version = typeof body.version === "string" ? body.version : null;
          }
        } catch {
          // Offline: the advisory stays unknown.
        }
        this.latest.set(driver, { version, checkedAt: this.now() });
      })().finally(() => {
        this.checking.delete(driver);
        this.options.changed();
      });
      this.checking.set(driver, run);
    }
  }

  /** Waits for checks in flight (tests). */
  async settled(): Promise<void> {
    await Promise.all(this.checking.values());
  }

  /** `versionAdvisory` and `updateState` fields for a provider snapshot. */
  fields(instanceId: string): Json {
    const installed = this.options.lookup(instanceId);
    if (!installed?.binary) return {};
    const known = this.latest.get(installed.driver);
    const current = installed.version;
    const latest = known?.version ?? null;
    const command = (this.options.command ?? updateCommand)(installed.driver, installed.binary);
    const behind = current !== null && latest !== null && compareVersions(latest, current) > 0;
    const advisory = {
      status: current === null || latest === null ? "unknown" : behind ? "behind_latest" : "current",
      currentVersion: current,
      latestVersion: latest,
      updateCommand: command,
      canUpdate: behind && command !== null,
      checkedAt: known ? new Date(known.checkedAt).toISOString() : null,
      message: behind ? `Version ${latest} is available.` : null,
    };
    const update = this.updates.get(instanceId);
    return { versionAdvisory: advisory, ...(update ? { updateState: update } : {}) };
  }

  /** `server.updateProvider`: runs the vendor updater and re-probes. */
  async update(instanceId: string): Promise<void> {
    const installed = this.options.lookup(instanceId);
    const driver = installed?.driver ?? instanceId;
    const fail = (reason: string) => new ServerProviderUpdateError({ provider: driver as never, reason });
    if (!installed?.binary) throw fail("The CLI is not installed on this machine.");
    const command = (this.options.command ?? updateCommand)(driver, installed.binary);
    if (command === null) throw fail("OpenSeek cannot update this provider; update it the way it was installed.");
    if (this.updates.get(instanceId)?.status === "running") throw fail("An update is already running.");
    const before = installed.version;
    const startedAt = new Date(this.now()).toISOString();
    const set = (state: Partial<UpdateState>) => {
      this.updates.set(instanceId, {
        ...(this.updates.get(instanceId) ?? { status: "idle", startedAt, finishedAt: null, message: null, output: null }),
        ...state,
      });
      this.options.changed();
    };
    set({ status: "running", startedAt, finishedAt: null, message: `Running ${command}`, output: null });
    const proc = Bun.spawn(["/bin/sh", "-c", command], {
      env: { ...process.env, PATH: pathWithVendorFolders() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = `${stdout}${stderr}`.slice(-OUTPUT_LIMIT) || null;
    const finishedAt = new Date(this.now()).toISOString();
    if (code !== 0) {
      const line = `${stderr || stdout}`.trim().split("\n").filter(Boolean).at(-1);
      set({ status: "failed", finishedAt, output, message: `The update failed${line ? `: ${line.slice(0, 300)}` : "."}` });
      throw fail(line?.slice(0, 300) || `exit code ${code}`);
    }
    await this.options.refresh();
    const after = this.options.lookup(instanceId)?.version ?? null;
    set({
      status: after !== null && after === before ? "unchanged" : "succeeded",
      finishedAt,
      output,
      message: after === null ? null : after === before ? `Already at ${after}.` : `Updated to ${after}.`,
    });
  }
}
