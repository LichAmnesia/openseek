// Codex, Claude, Antigravity and Grok as provider instances, run by nativeRunner.ts through their own CLIs. Each is
// probed once in the background: whether the CLI is on PATH, its version, and whether it says it
// is signed in (its own `auth status` / `login status` answer; OpenSeek never reads its tokens).
import { homedir } from "node:os";
import { join } from "node:path";

import { resolveProviderInstanceEnabled } from "@openseek-gui/contracts";

import { GOAL_SLASH_COMMAND } from "./goals.ts";

import { canAuthenticate } from "./providerAuth.ts";
import { canInstall, pathWithVendorFolders } from "./providerInstall.ts";
import type { Json } from "./store.ts";

interface External {
  readonly driver: string;
  readonly displayName: string;
  readonly binary: string;
  readonly authArgs: ReadonlyArray<string>;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}

export const EXTERNAL_PROVIDERS: ReadonlyArray<External> = [
  {
    driver: "codex",
    displayName: "Codex",
    binary: "codex",
    authArgs: ["login", "status"],
    models: [{ slug: "default", name: "Default (your Codex config)" }],
  },
  {
    driver: "claudeAgent",
    displayName: "Claude",
    binary: "claude",
    authArgs: ["auth", "status"],
    models: [
      { slug: "default", name: "Default" },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ],
  },
  {
    driver: "antigravity",
    displayName: "Antigravity",
    binary: "agy",
    authArgs: [],
    models: [{ slug: "default", name: "Default (Gemini)" }],
  },
  {
    driver: "grok",
    displayName: "Grok",
    binary: "grok",
    authArgs: [],
    models: [{ slug: "default", name: "Default (your Grok config)" }],
  },
];

export interface ProbeResult {
  readonly path: string | null;
  readonly version: string | null;
  /** Null when the CLI gave no clear answer. */
  readonly signedIn: boolean | null;
  /** How it is signed in ("ChatGPT", "Claude Max"), never an account name. */
  readonly authLabel?: string;
}

type Probe = (external: External, binaryPath?: string, env?: Record<string, string>) => Promise<ProbeResult>;

/** The CLI an instance runs: its configured binary path, else the name on PATH or in a vendor folder. */
export function findBinary(name: string): string | null {
  return Bun.which(name, { PATH: pathWithVendorFolders() });
}

const VERSION = /\d+\.\d+(?:\.\d+)?(?:[-+.][\w.]+)?/;

async function output(argv: string[], env?: Record<string, string>): Promise<string | null> {
  try {
    const child = Bun.spawn(argv, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(), 8_000);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    clearTimeout(timer);
    await child.exited;
    return `${out}\n${err}`;
  } catch {
    return null;
  }
}

/** Reads `claude auth status` (JSON) or `codex login status` (a sentence). */
export function parseAuthStatus(driver: string, text: string | null): Pick<ProbeResult, "signedIn" | "authLabel"> {
  if (text === null) return { signedIn: null };
  if (driver === "claudeAgent") {
    try {
      const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
      const plan = typeof json.subscriptionType === "string" ? json.subscriptionType : null;
      return {
        signedIn: json.loggedIn === true,
        ...(json.loggedIn === true
          ? { authLabel: plan ? `Claude ${plan[0]!.toUpperCase()}${plan.slice(1)}` : "Claude account" }
          : {}),
      };
    } catch {
      return { signedIn: null };
    }
  }
  const signedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
  const via = text.match(/logged in using ([\w .-]+)/i)?.[1]?.trim();
  return { signedIn, ...(signedIn && via ? { authLabel: via } : {}) };
}

export const probeCli: Probe = async (external, binaryPath, env) => {
  const path = findBinary(binaryPath || external.binary);
  if (!path) return { path: null, version: null, signedIn: null };
  const [version, auth] = await Promise.all([
    output([path, "--version"], env),
    external.authArgs.length > 0 ? output([path, ...external.authArgs], env) : Promise.resolve(null),
  ]);
  return {
    path,
    version: version?.match(VERSION)?.[0] ?? null,
    ...parseAuthStatus(external.driver, auth),
  };
};

type InstanceSettings = Record<
  string,
  { driver?: string; enabled?: boolean; displayName?: string; accentColor?: string; config?: unknown } | undefined
>;

const expandHome = (path: string) => (path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/**
 * The environment that points an instance's CLI at its own account: Claude's CLAUDE_CONFIG_DIR and
 * Codex's CODEX_HOME (the shadow home, when set, keeps that account's sign-in apart). Empty for the
 * default home, so the default instances run exactly as the CLI would in a terminal.
 */
export function instanceEnv(driver: string, config: unknown): Record<string, string> {
  const fields = (config ?? {}) as { homePath?: unknown; shadowHomePath?: unknown };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? expandHome(value.trim()) : undefined);
  if (driver === "claudeAgent") {
    const home = text(fields.homePath);
    return home ? { CLAUDE_CONFIG_DIR: home } : {};
  }
  if (driver === "codex") {
    const home = text(fields.shadowHomePath) ?? text(fields.homePath);
    return home ? { CODEX_HOME: home } : {};
  }
  return {};
}

interface Entry {
  readonly instanceId: string;
  readonly external: External;
  readonly instance: InstanceSettings[string];
}

/** The default instance of every CLI, then each extra instance (a second account) the user added. */
function entries(instances: InstanceSettings | undefined): Entry[] {
  const all = instances ?? {};
  return EXTERNAL_PROVIDERS.flatMap((external) => [
    { instanceId: external.driver, external, instance: all[external.driver] },
    ...Object.entries(all)
      .filter(([id, instance]) => id !== external.driver && instance?.driver === external.driver)
      .map(([instanceId, instance]) => ({ instanceId, external, instance })),
  ]);
}

const binaryPathOf = (instance: InstanceSettings[string]) => {
  const config = instance?.config as { binaryPath?: unknown } | undefined;
  return typeof config?.binaryPath === "string" && config.binaryPath.trim() ? config.binaryPath.trim() : undefined;
};

/** Reports what is known so far: installed from PATH right away, version and sign-in once probed. */
export function externalProviders(
  instances: () => InstanceSettings | undefined,
  probe: Probe = probeCli,
): {
  providers: () => Json[];
  ready: Promise<void>;
  refresh: () => Promise<void>;
  /** Re-probes when an instance was added or removed, or its CLI or home changed. */
  refreshIfChanged: () => Promise<void> | undefined;
  onChange: (listener: () => void) => () => void;
  lookup: (
    instanceId: string,
  ) => { driver: string; binary: string | null; version: string | null; env: Record<string, string> } | null;
} {
  const found = new Map<string, ProbeResult>();
  const listeners = new Set<() => void>();
  let checkedAt = new Date().toISOString();
  const resultOf = (entry: Entry): ProbeResult =>
    found.get(entry.instanceId) ?? {
      path: findBinary(binaryPathOf(entry.instance) ?? entry.external.binary),
      version: null,
      signedIn: null,
    };
  const refresh = () =>
    Promise.all(
      entries(instances()).map(async (entry) => {
        found.set(
          entry.instanceId,
          await probe(entry.external, binaryPathOf(entry.instance), instanceEnv(entry.external.driver, entry.instance?.config)),
        );
      }),
    ).then(() => {
      checkedAt = new Date().toISOString();
      for (const listener of listeners) listener();
    });
  const probeKey = () =>
    JSON.stringify(
      entries(instances()).map((entry) => [
        entry.instanceId,
        binaryPathOf(entry.instance) ?? null,
        instanceEnv(entry.external.driver, entry.instance?.config),
      ]),
    );
  let probedKey = probeKey();
  const ready = refresh();
  return {
    ready,
    refresh,
    refreshIfChanged: () => {
      const key = probeKey();
      if (key === probedKey) return undefined;
      probedKey = key;
      return refresh();
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    lookup: (instanceId) => {
      const entry = entries(instances()).find((candidate) => candidate.instanceId === instanceId);
      if (!entry) return null;
      const result = resultOf(entry);
      return {
        driver: entry.external.driver,
        binary: result.path,
        version: result.version,
        env: instanceEnv(entry.external.driver, entry.instance?.config),
      };
    },
    providers: () =>
      entries(instances()).map((entry) => {
        const { external, instance, instanceId } = entry;
        const result = resultOf(entry);
        const enabled = resolveProviderInstanceEnabled({
          driver: external.driver,
          ...(instance?.enabled === undefined ? {} : { enabled: instance.enabled }),
          ...(instance?.config === undefined ? {} : { config: instance.config }),
        } as never);
        const installed = result.path !== null;
        const signedOut = result.signedIn === false;
        const status = !enabled ? "disabled" : !installed ? "error" : signedOut ? "warning" : "ready";
        const displayName = instance?.displayName?.trim() || external.displayName;
        return {
          instanceId,
          driver: external.driver,
          displayName,
          ...(instance?.accentColor ? { accentColor: instance.accentColor } : {}),
          enabled,
          installed,
          version: result.version,
          status,
          auth:
            result.signedIn === null
              ? { status: "unknown" }
              : result.signedIn
                ? { status: "authenticated", ...(result.authLabel ? { label: result.authLabel } : {}) }
                : { status: "unauthenticated" },
          checkedAt,
          ...(installed
            ? signedOut
              ? {
                  message: canAuthenticate(external.driver)
                    ? `Sign in to ${displayName} to use it.`
                    : `Sign in with \`${external.binary}\` in a terminal.`,
                }
              : {}
            : {
                message: `${external.displayName} is not installed on this machine.`,
                availability: "unavailable",
                unavailableReason: `Install the ${external.binary} CLI to use ${external.displayName}.`,
              }),
          setup: { canAuthenticate: installed && canAuthenticate(external.driver), canInstall: canInstall(external.driver) },
          models: external.models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
          slashCommands: [GOAL_SLASH_COMMAND],
          skills: [],
        } satisfies Json;
      }),
  };
}
