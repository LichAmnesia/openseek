// Installing a provider's CLI from Settings → Providers: the vendor's own install script, as
// T3 Code runs it (curl … | sh, into ~/.local/bin; no Node, no sudo). OpenSeek keeps no managed
// copy, so there is nothing of its own to remove.
import { homedir } from "node:os";

import { ProviderSetupError } from "@openseek-gui/contracts";
import {
  type VendorCliInstallDriver,
  vendorCliBinary,
  vendorCliInstallCommand,
  vendorCliInstallDirectories,
} from "@openseek-gui/shared/vendorCliInstall";

type Phase = "idle" | "downloading" | "extracting" | "verifying" | "succeeded" | "failed" | "cancelled";

export interface InstallState {
  driver: string;
  operationId: string | null;
  phase: Phase;
  downloadedBytes: number;
  totalBytes: number | null;
  version: string | null;
  installedVersion: string | null;
  executablePath: string | null;
  source: "managed" | "local" | null;
  canRemove: boolean;
  message: string | null;
}

const INSTALLABLE = new Set(["claudeAgent", "codex", "antigravity"]);

export const canInstall = (driver: string) => INSTALLABLE.has(driver);

/** PATH with the folders the vendor scripts install into, which a running process never gains. */
export function pathWithVendorFolders(path = process.env.PATH ?? ""): string {
  const extra = vendorCliInstallDirectories({ platform: process.platform, home: homedir(), env: process.env });
  const parts = path.split(":").filter(Boolean);
  return [...parts, ...extra.filter((dir) => !parts.includes(dir))].join(":");
}

export interface ProviderInstallOptions {
  resolve(instanceId: string): { driver: string; binary: string | null; version: string | null } | null;
  /** Re-probes providers; resolves once the new version is known. */
  onChanged(): Promise<void> | void;
  /** The shell command to run; the vendor script by default (tests replace it). */
  command?(driver: VendorCliInstallDriver): string;
}

const failure = (instanceId: string, operation: string, detail: string) =>
  new ProviderSetupError({ instanceId: instanceId as never, operation, detail });

export class ProviderInstall {
  private readonly states = new Map<string, InstallState>();
  private readonly running = new Map<string, { id: string; proc: ReturnType<typeof Bun.spawn> }>();
  private readonly listeners = new Map<string, Set<(state: InstallState) => void>>();

  constructor(private readonly options: ProviderInstallOptions) {}

  state(instanceId: string): InstallState {
    const resolved = this.options.resolve(instanceId);
    const driver = resolved?.driver ?? instanceId;
    const base: InstallState = {
      driver,
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      totalBytes: null,
      version: null,
      installedVersion: resolved?.version ?? null,
      executablePath: resolved?.binary ?? null,
      source: resolved?.binary ? "local" : null,
      canRemove: false,
      message: null,
    };
    const kept = this.states.get(instanceId);
    return kept ? { ...base, ...kept, installedVersion: resolved?.version ?? kept.installedVersion, executablePath: resolved?.binary ?? null } : base;
  }

  subscribe(instanceId: string, listener: (state: InstallState) => void): () => void {
    const set = this.listeners.get(instanceId) ?? new Set();
    set.add(listener);
    this.listeners.set(instanceId, set);
    listener(this.state(instanceId));
    return () => set.delete(listener);
  }

  start(instanceId: string): InstallState {
    const resolved = this.options.resolve(instanceId);
    if (!resolved) throw failure(instanceId, "install", "This provider instance is no longer available.");
    if (!canInstall(resolved.driver)) throw failure(instanceId, "install", "OpenSeek cannot install this provider's CLI.");
    if (this.running.has(instanceId)) return this.state(instanceId);
    const driver = resolved.driver as VendorCliInstallDriver;
    const command = this.options.command?.(driver) ?? vendorCliInstallCommand(driver, process.platform === "win32" ? "windows" : "darwin");
    const id = crypto.randomUUID();
    const proc = Bun.spawn(["/bin/sh", "-c", command], {
      env: { ...process.env, PATH: pathWithVendorFolders() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.running.set(instanceId, { id, proc });
    const set = (patch: Partial<InstallState>) => this.publish(instanceId, { ...this.state(instanceId), ...patch, operationId: id });
    set({ phase: "downloading", message: `Running ${command}`, downloadedBytes: 0 });
    let tail = "";
    let bytes = 0;
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        bytes += chunk.byteLength;
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2000);
      }
    };
    void Promise.all([read(proc.stdout), read(proc.stderr)])
      .catch(() => {})
      .then(() => proc.exited)
      .then(async (code) => {
        const current = this.running.get(instanceId);
        if (current?.id !== id) return;
        this.running.delete(instanceId);
        if (code !== 0) {
          const line = tail.trim().split("\n").filter(Boolean).at(-1);
          set({ phase: "failed", message: `The ${vendorCliBinary(driver)} install script failed${line ? `: ${line.slice(0, 300)}` : "."}` });
          return;
        }
        set({ phase: "verifying", downloadedBytes: bytes, message: null });
        await this.options.onChanged();
        const after = this.options.resolve(instanceId);
        if (!after?.binary) {
          set({ phase: "failed", message: `The install script finished, but ${vendorCliBinary(driver)} is still not on PATH.` });
          return;
        }
        set({ phase: "succeeded", version: after.version, message: null });
      });
    return this.state(instanceId);
  }

  cancel(instanceId: string, operationId: string): InstallState {
    const current = this.running.get(instanceId);
    if (current && current.id === operationId) {
      this.running.delete(instanceId);
      current.proc.kill();
      this.publish(instanceId, { ...this.state(instanceId), phase: "cancelled", operationId, message: null });
    }
    return this.state(instanceId);
  }

  remove(instanceId: string): never {
    throw failure(instanceId, "remove", "OpenSeek did not install this CLI; remove it the way it was installed.");
  }

  private publish(instanceId: string, state: InstallState) {
    this.states.set(instanceId, state);
    for (const listener of this.listeners.get(instanceId) ?? []) listener(state);
  }
}
