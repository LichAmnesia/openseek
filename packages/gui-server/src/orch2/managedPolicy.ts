// Managed policy (upstream docs/user/managed-policy.md): an administrator's machine-wide JSON file
// sets setting defaults, locks settings, and limits what the environment may do. OpenSeek reads it
// once at startup from /Library/Application Support/OpenSeek/policy.json (macOS) or
// /etc/openseek/policy.json (Linux), or OPENSEEK_GUI_POLICY_FILE. A file that does not decode
// (an unknown key may be a restriction this build cannot enforce) stops the server, as upstream.
//
// Enforced here: setting defaults and locks, the runtime-mode ceiling, the allowed drivers, and
// remote clients. T3 Connect, webhook tasks, cookie import and the preview tunnel do not exist in
// OpenSeek, so their limits hold trivially; telemetry is already off.
import { existsSync, readFileSync } from "node:fs";

import {
  ManagedPolicyDocument,
  type ManagedPolicySummary,
  type RuntimeMode,
  clampManagedRuntimeMode,
  isManagedDriverAllowed,
  managedCapabilityDenial,
  managedPolicyDeniedMessage,
  managedRuntimeModeDenial,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

const decodeDocument = Schema.decodeUnknownSync(ManagedPolicyDocument, { onExcessProperty: "error" });

export const POLICY_PATHS: Readonly<Record<string, string>> = {
  darwin: "/Library/Application Support/OpenSeek/policy.json",
  linux: "/etc/openseek/policy.json",
};

export class ManagedPolicyError extends Error {}

export interface LoadedPolicy {
  readonly path: string;
  readonly document: ManagedPolicyDocument;
  readonly summary: ManagedPolicySummary;
}

/** The policy in force, or null when none is deployed. Throws when the file cannot be used. */
export function loadManagedPolicy(
  path: string | undefined = process.env.OPENSEEK_GUI_POLICY_FILE ?? POLICY_PATHS[process.platform],
): LoadedPolicy | null {
  if (!path || !existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new ManagedPolicyError(`The managed policy at ${path} is not readable JSON: ${String(cause)}`);
  }
  let document: ManagedPolicyDocument;
  try {
    document = decodeDocument(raw);
  } catch (cause) {
    throw new ManagedPolicyError(`The managed policy at ${path} is not valid: ${String(cause)}`);
  }
  return { path, document, summary: summarize(document) };
}

export function summarize(document: ManagedPolicyDocument): ManagedPolicySummary {
  const limits = document.limits;
  const connect =
    limits?.connect === false || (limits?.clients !== undefined && !limits.clients.includes("remote"))
      ? false
      : limits?.connect;
  const summaryLimits = limits
    ? {
        ...(limits.maxRuntimeMode ? { maxRuntimeMode: limits.maxRuntimeMode } : {}),
        ...(limits.clients ? { clients: limits.clients } : {}),
        ...(connect === undefined ? {} : { connect }),
        ...(limits.webhookTasks === undefined ? {} : { webhookTasks: limits.webhookTasks }),
        ...(limits.telemetry === undefined ? {} : { telemetry: limits.telemetry }),
        ...(limits.browserCookieImport === undefined ? {} : { browserCookieImport: limits.browserCookieImport }),
        ...(limits.previewTunnel === undefined ? {} : { previewTunnel: limits.previewTunnel }),
        ...(limits.worktreeLayoutCommands === undefined
          ? {}
          : { worktreeLayoutCommands: limits.worktreeLayoutCommands }),
        ...(limits.providers
          ? {
              providers: {
                ...(limits.providers.allowedDrivers ? { allowedDrivers: limits.providers.allowedDrivers } : {}),
                ...(limits.providers.instances
                  ? {
                      lockedInstanceFields: Object.fromEntries(
                        Object.entries(limits.providers.instances)
                          .filter(([, instance]) => instance.locked)
                          .map(([driver, instance]) => [
                            driver,
                            [
                              ...(instance.binaryPath ? ["config.binaryPath"] : []),
                              ...(instance.launchArgs ? ["config.launchArgs"] : []),
                              ...(instance.environment ?? []).map((variable) => `environment.${variable.name}`),
                            ],
                          ]),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
        ...(limits.updates ? { updates: { mode: limits.updates.mode, ...(limits.updates.allowNightly === undefined ? {} : { allowNightly: limits.updates.allowNightly }) } } : {}),
      }
    : undefined;
  return {
    organization: document.organization,
    ...(document.supportUrl ? { supportUrl: document.supportUrl } : {}),
    lockedSettings: Object.entries(document.settings ?? {})
      .filter(([, setting]) => setting.locked)
      .map(([path]) => path),
    ...(summaryLimits ? { limits: summaryLimits as never } : {}),
  };
}

const has = (object: unknown, path: string): boolean => {
  let current = object;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) return false;
    current = (current as Record<string, unknown>)[key];
  }
  return true;
};

const set = (object: Record<string, unknown>, path: string, value: unknown) => {
  const keys = path.split(".");
  let current = object;
  for (const key of keys.slice(0, -1)) {
    const next = current[key];
    current[key] = next !== null && typeof next === "object" && !Array.isArray(next) ? { ...(next as object) } : {};
    current = current[key] as Record<string, unknown>;
  }
  current[keys.at(-1)!] = value;
};

/**
 * The encoded settings with the policy applied: a locked value always, a default only where the
 * user's own document (`stored`, before defaults) leaves the path unset.
 */
export function applyPolicySettings(
  encoded: Record<string, unknown>,
  stored: unknown,
  document: ManagedPolicyDocument | undefined,
): Record<string, unknown> {
  if (!document?.settings) return encoded;
  const next = { ...encoded };
  for (const [path, setting] of Object.entries(document.settings)) {
    if (setting.locked || !has(stored, path)) set(next, path, setting.value);
  }
  return next;
}

/** What the rest of the server asks of the policy; every answer is "allowed" without one. */
export interface PolicyGate {
  readonly summary: ManagedPolicySummary | undefined;
  /** Why a thread may not be put in `mode`, or undefined. */
  runtimeModeDenial(mode: string): string | undefined;
  /** The mode a turn runs in: `mode`, or the broadest the policy allows. */
  clampRuntimeMode(mode: string): string;
  /** Why a driver's instances may not run, or undefined. */
  driverDenial(driver: string): string | undefined;
  /** Why other devices may not connect, or undefined. */
  remoteDenial(): string | undefined;
}

export function policyGate(summary: ManagedPolicySummary | undefined): PolicyGate {
  return {
    summary,
    runtimeModeDenial: (mode) => managedRuntimeModeDenial(summary, mode as RuntimeMode),
    clampRuntimeMode: (mode) => clampManagedRuntimeMode(summary, mode as RuntimeMode) ?? "approval-required",
    driverDenial: (driver) =>
      summary && !isManagedDriverAllowed(summary, driver as never)
        ? managedPolicyDeniedMessage(summary.organization, `the ${driver} provider`)
        : undefined,
    remoteDenial: () => managedCapabilityDenial(summary, "remoteClients"),
  };
}
