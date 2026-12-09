// Server-declared RPC namespace capabilities. The OpenSeek server may deliver a
// `capabilities` table with server.getConfig marking each RPC namespace true/false;
// the UI hides the entries of namespaces the server does not support. A missing
// table (or key) means supported, so servers without one keep every entry.

import type { SettingsPath, SettingsSearchItem } from "../components/settings/settingsSearch";

export const SERVER_RPC_NAMESPACES = [
  "pullRequests",
  "issues",
  "issueTrackers",
  "sourceControl",
  "peerLinks",
  "device",
  "preview",
  "cloud",
  "guestShare",
  "secrets",
] as const;

export type ServerRpcNamespace = (typeof SERVER_RPC_NAMESPACES)[number];

export type ServerRpcCapabilities = Readonly<Record<ServerRpcNamespace, boolean>>;

type RpcCapabilitiesTable = Partial<Record<ServerRpcNamespace, boolean>>;

const ALL_SUPPORTED: ServerRpcCapabilities = Object.freeze(
  Object.fromEntries(SERVER_RPC_NAMESPACES.map((namespace) => [namespace, true])) as Record<
    ServerRpcNamespace,
    boolean
  >,
);

export function readServerCapabilities(config: unknown): ServerRpcCapabilities {
  const table = (config as { readonly capabilities?: RpcCapabilitiesTable | null } | null | undefined)
    ?.capabilities;
  if (table === null || table === undefined || typeof table !== "object") return ALL_SUPPORTED;
  const capabilities = {} as Record<ServerRpcNamespace, boolean>;
  for (const namespace of SERVER_RPC_NAMESPACES) {
    capabilities[namespace] = table[namespace] !== false;
  }
  return capabilities;
}

/**
 * A namespace is offered when at least one loaded server config supports it. With
 * no server configs at all nothing is hidden, so entries keep their existing
 * availability gates until a server answers.
 */
export function resolveServerCapabilities(configs: Iterable<unknown>): ServerRpcCapabilities {
  const loaded = [...configs];
  if (loaded.length === 0) return ALL_SUPPORTED;
  const resolved = loaded.map((config) => readServerCapabilities(config));
  const capabilities = {} as Record<ServerRpcNamespace, boolean>;
  for (const namespace of SERVER_RPC_NAMESPACES) {
    capabilities[namespace] = resolved.some((candidate) => candidate[namespace]);
  }
  return capabilities;
}

/** Settings pages whose entries follow a server capability. */
export const SETTINGS_PATH_CAPABILITIES: Readonly<
  Partial<Record<SettingsPath, ServerRpcNamespace>>
> = Object.freeze({
  "/settings/browser": "preview",
  "/settings/devices": "device",
  "/settings/secrets": "secrets",
  "/settings/source-control": "sourceControl",
});

export function isSettingsPathSupported(
  path: SettingsPath,
  capabilities: ServerRpcCapabilities,
): boolean {
  const namespace = SETTINGS_PATH_CAPABILITIES[path];
  return namespace === undefined || capabilities[namespace];
}

/** Search entries whose subject belongs to another namespace than the page they target. */
const SETTINGS_SEARCH_ITEM_CAPABILITIES: Readonly<Record<string, ServerRpcNamespace>> =
  Object.freeze({
    "issue-trackers": "issueTrackers",
  });

/** Drops search entries whose target page or feature flag is gated off by a capability. */
export function filterSettingsSearchItemsByCapabilities(
  items: ReadonlyArray<SettingsSearchItem>,
  capabilities: ServerRpcCapabilities,
): SettingsSearchItem[] {
  return items.filter((item) => {
    if (!isSettingsPathSupported(item.to, capabilities)) return false;
    const itemNamespace = SETTINGS_SEARCH_ITEM_CAPABILITIES[item.id];
    if (itemNamespace !== undefined && !capabilities[itemNamespace]) return false;
    if (item.secretProvidersOnly && !capabilities.secrets) return false;
    if (item.cloudOnly && !capabilities.cloud) return false;
    if (item.peerLinksOnly && !capabilities.peerLinks) return false;
    return true;
  });
}
