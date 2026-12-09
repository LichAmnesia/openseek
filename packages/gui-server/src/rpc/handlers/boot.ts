// The handlers the upstream client needs to finish connecting: server config, and empty
// shell / terminal / vcs subscriptions until the real groups (S01+) replace them.
import { AUTH_DESCRIPTOR, environmentDescriptor, type EnvironmentInfo } from "../app.ts";
import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@openseek-gui/shared/keybindings";

import type { KeybindingsStore } from "../keybindings.ts";
import { SettingsStore } from "../settings.ts";
import { type TextGeneratorConfig, textGenerators } from "../textGenerators.ts";

/** What ServerConfig reports beyond providers and settings: shortcuts and launchable editors. */
export interface BootExtras {
  readonly keybindings?: KeybindingsStore;
  readonly availableEditors?: () => ReadonlyArray<string>;
  readonly revealInFileManager?: boolean;
  /** Where `projects.ensureScratch` keeps its folder; lets the UI start threads without a project. */
  readonly scratchWorkspaceRoot?: string;
  /** The administrator's managed policy, as clients see it. */
  readonly managedPolicy?: unknown;
  /** Tells subscribers when provider statuses change (a sign-in, an install, a refresh). */
  readonly onProvidersChanged?: (listener: () => void) => () => void;
  /** Network access: the auth policy, the addresses other machines use, and change events. */
  readonly network?: {
    readonly policy: () => string;
    readonly directEndpoints: () => ReadonlyArray<unknown>;
    readonly onChange: (listener: () => void) => () => void;
  };
}

/** RPC namespaces this server serves; the UI hides the entries of the false ones. */
export const SERVER_CAPABILITIES: Readonly<Record<string, boolean>> = {
  pullRequests: true,
  sourceControl: true,
  issues: true,
  issueTrackers: false,
  peerLinks: true,
  device: true,
  preview: true,
  cloud: false,
  guestShare: false,
  secrets: false,
};

/** The wire form of `ServerConfig` for this environment. */
export function serverConfig(
  info: EnvironmentInfo,
  providers: ReadonlyArray<unknown> = [],
  settings: Record<string, unknown> = { providerInstances: providerInstances(providers) },
  extras: BootExtras = {},
) {
  return {
    environment: { ...environmentDescriptor(info) },
    auth: { ...AUTH_DESCRIPTOR, ...(extras.network ? { policy: extras.network.policy() } : {}) },
    ...(extras.network && extras.network.directEndpoints().length > 0
      ? { directEndpoints: extras.network.directEndpoints() }
      : {}),
    cwd: info.cwd,
    keybindingsConfigPath: extras.keybindings?.path ?? `${info.cwd}/.openseek/keybindings.json`,
    keybindings: extras.keybindings?.resolved() ?? DEFAULT_RESOLVED_KEYBINDINGS,
    issues: [],
    providers,
    availableEditors: extras.availableEditors?.() ?? [],
    ...(extras.revealInFileManager ? { shellRevealInFileManager: true } : {}),
    ...(extras.scratchWorkspaceRoot ? { scratchWorkspaceRoot: extras.scratchWorkspaceRoot } : {}),
    ...(extras.managedPolicy ? { managedPolicy: extras.managedPolicy } : {}),
    observability: {
      logsDirectoryPath: `${info.cwd}/.openseek/logs`,
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    capabilities: SERVER_CAPABILITIES,
    threadSnapshotPagination: true,
    threadFind: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  };
}

/**
 * Unconfigured non-upstream instances count as disabled, so each served provider is listed
 * as an explicitly enabled instance.
 */
export function providerInstances(
  providers: ReadonlyArray<unknown>,
): Record<string, { driver: string; enabled: true }> {
  const entries: Record<string, { driver: string; enabled: true }> = {};
  for (const provider of providers) {
    const { instanceId, driver } = provider as { instanceId?: unknown; driver?: unknown };
    if (typeof instanceId === "string" && typeof driver === "string") {
      entries[instanceId] = { driver, enabled: true };
    }
  }
  return entries;
}

/** Yields `first`, then stays open until the client unsubscribes. */
async function* holdOpen<A>(first: ReadonlyArray<A>, signal: AbortSignal): AsyncIterable<A> {
  yield* first;
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
}

export function bootHandlers(
  info: EnvironmentInfo,
  providers: () => ReadonlyArray<unknown> = () => [],
  settings: SettingsStore = new SettingsStore(undefined, providerInstances(providers())),
  extras: BootExtras = {},
): PlainHandlers {
  // Editors are looked up once: PATH does not change under a running server.
  const editors = extras.availableEditors?.();
  const fixed: BootExtras = { ...extras, ...(editors ? { availableEditors: () => editors } : {}) };
  const config = () => serverConfig(info, providers(), settings.get(), fixed);
  const keybindings = extras.keybindings;
  const generators = textGenerators(
    (id) => (settings.materialized().textGenerators as Record<string, TextGeneratorConfig | undefined>)[id],
  );
  return {
    "server.probe": async () => ({ serverTime: new Date().toISOString() }),
    "server.getConfig": async () => config(),
    "server.getSettings": async () => settings.get(),
    "server.updateSettings": async (input: { patch: unknown; providerInstanceMutation?: unknown }) =>
      settings.update(input),
    "server.listTextGeneratorModels": async (input: Parameters<typeof generators.listModels>[0]) =>
      generators.listModels(input),
    subscribeServerConfig: (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        push({ version: 1, type: "snapshot", config: config() });
        const offSettings = settings.onChange((next) =>
          push({ version: 1, type: "settingsUpdated", payload: { settings: next } }),
        );
        const offKeys = keybindings?.onChange(() =>
          push({ version: 1, type: "keybindingsUpdated", payload: keybindings.snapshot() }),
        );
        const offProviders = extras.onProvidersChanged?.(() =>
          push({ version: 1, type: "providerStatuses", payload: { providers: providers() } }),
        );
        const offNetwork = extras.network?.onChange(() =>
          push({ version: 1, type: "discoveryUpdated", payload: { directEndpoints: extras.network!.directEndpoints() } }),
        );
        return () => {
          offSettings();
          offKeys?.();
          offProviders?.();
          offNetwork?.();
        };
      }),
    ...(keybindings
      ? {
          "server.upsertKeybinding": async (input: never) => keybindings.upsert(input),
          "server.removeKeybinding": async (input: never) => keybindings.remove(input),
        }
      : {}),
    subscribeServerLifecycle: (_payload, { signal }) =>
      holdOpen(
        [
          {
            version: 1,
            sequence: 1,
            type: "welcome",
            payload: {
              environment: environmentDescriptor(info),
              cwd: info.cwd,
              projectName: info.cwd.split("/").filter(Boolean).at(-1) ?? "workspace",
              bootstrapStatus: "complete",
            },
          },
        ],
        signal,
      ),
    "orchestration.subscribeShell": (_payload, { signal }) =>
      holdOpen(
        [
          {
            kind: "snapshot",
            snapshot: {
              schemaVersion: 1,
              snapshotSequence: 0,
              projects: [],
              threads: [],
              archivedThreads: [],
            },
          },
          { kind: "synchronized" },
        ],
        signal,
      ),
    subscribeTerminalMetadata: (_payload, { signal }) =>
      holdOpen([{ type: "snapshot", terminals: [] }], signal),
  } as PlainHandlers;
}
