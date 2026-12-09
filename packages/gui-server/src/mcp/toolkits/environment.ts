// openseek_environment_* and openseek_mcp_server*: this environment's identity, preferences and
// machine load, and the MCP servers it gives agents (upstream apps/server/src/mcp/toolkits/
// environment @962ed9cb, minus the peer-link tools). Settings change through server.updateSettings,
// as the Settings screens do; sensitive values stay in the secret store it keeps.
import {
  BackgroundActivityProfile,
  McpServerName,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpEnvironmentTarget,
  ProjectId,
  SecretRef,
  type ServerSettings,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { type McpToolDefinition, McpToolError, type RpcCall } from "../server.ts";
import {
  type CallerLookup,
  call,
  defineTool,
  environmentDescriptor,
  hints,
  readSettings,
  requireEnvironmentWriter,
  requireThisEnvironment,
  structured,
  updateSettings,
} from "./common.ts";

export interface EnvironmentToolsDeps {
  readonly rpc: RpcCall;
  readonly caller: CallerLookup;
  /** Live (not deleted) projects in their wire form; only ids are read. */
  readonly listProjects: () => ReadonlyArray<Record<string, unknown>>;
  /** Spends a `secretRef` from `request_secret`; without it, a secretRef is refused. */
  readonly consumeSecret?: ConsumeSecret;
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
  };
}

type McpServerEntry = McpServerConfig | McpServerProjectOverride;

// The wire blanks a stored secret and marks it valueRedacted; a typed-in one still has its value.
const isStored = (variable: { readonly value: string; readonly valueRedacted?: boolean | undefined }) =>
  variable.value !== "" || variable.valueRedacted === true;

/** MCP servers as `openseek_mcp_servers_read` shows them: a secret only as `{ stored }`. */
export function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: isStored(variable) } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? { enabled, command: transport.command, args: transport.args, env: values(transport.env) }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: isStored(transport.oauth.clientSecret) }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue = string | { readonly secretRef: string; readonly prefix?: string } | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}

const SECRET_REF_UNSUPPORTED =
  "This server cannot read a `secretRef`. Write the value as `${ENV_VAR}` for an environment variable, or ask the user to enter the secret in Settings > Tools.";

/** Spends a one-use `secretRef` from `request_secret` (orch2/secretRequests.ts) for its value. */
export type ConsumeSecret = (ref: string) => string;

const secretValue = (value: { readonly secretRef: string; readonly prefix?: string }, consume: ConsumeSecret | undefined) => {
  if (consume === undefined) throw new McpToolError(SECRET_REF_UNSUPPORTED);
  try {
    return `${value.prefix ?? ""}${consume(value.secretRef)}`;
  } catch (cause) {
    throw new McpToolError(cause instanceof Error ? cause.message : String(cause));
  }
};

/** Upstream's EnvironmentToolkit.mcpServerConfig, without secret requests. */
function mcpServerConfig(
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  consume?: ConsumeSecret,
): McpServerConfig {
  if ((server.command === undefined) === (server.url === undefined))
    throw new McpToolError("Give either `command` or `url`.");
  if (server.command !== undefined && server.headers !== undefined)
    throw new McpToolError("`headers` go with `url`.");
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined))
    throw new McpToolError("`args` and `env` go with `command`.");
  if (server.command !== undefined && server.oauth !== undefined)
    throw new McpToolError("`oauth` goes with `url`.");
  const entries = Object.entries((server.command === undefined ? server.headers : server.env) ?? {});
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && isStored(variable) ? [variable.name] : []),
    ),
  );
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) throw new McpToolError(`No secret is stored for ${name}.`);
    if ("secretRef" in value && consume === undefined) throw new McpToolError(SECRET_REF_UNSUPPORTED);
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    isStored(transport.oauth.clientSecret);
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret)
      throw new McpToolError("No OAuth client secret is stored for this server.");
    if ("secretRef" in oauthSecret && consume === undefined) throw new McpToolError(SECRET_REF_UNSUPPORTED);
  }
  // A redacted sensitive variable with no value keeps the secret the store already holds.
  // A secretRef's value is stored as a sensitive value: the settings layer keeps it in the
  // owner-only secrets file and shows it redacted.
  const variables: McpServerVariable[] = entries.map(([name, value]) =>
    typeof value === "string"
      ? { name, value, sensitive: false }
      : "secretRef" in value
        ? { name, value: secretValue(value, consume), sensitive: true }
        : { name, value: "", sensitive: true, valueRedacted: true },
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "secretRef" in oauthSecret
          ? { value: secretValue(oauthSecret, consume), sensitive: true }
          : { value: "", sensitive: true, valueRedacted: true };
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http", url: server.url!, headers: variables, ...oauth }
        : { type: "stdio", command: server.command, args: server.args ?? [], env: variables },
  };
}

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
function projectServerEntry(
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  consume?: ConsumeSecret,
): McpServerProjectOverride {
  if (server.command !== undefined || server.url !== undefined) return mcpServerConfig(server, existing, consume);
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined)
    throw new McpToolError("Give `command` or `url`, or only `enabled` to switch the environment's.");
  if (inherited === undefined)
    throw new McpToolError("The environment has no server by that name to switch.");
  return { enabled: server.enabled ?? true };
}

const PreferenceFields = {
  defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
  sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
};

const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const McpServerWrite = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  command: Schema.optionalKey(TrimmedNonEmptyString),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, McpValueWrite)),
  url: Schema.optionalKey(TrimmedNonEmptyString),
  headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, McpValueWrite)),
  oauth: Schema.optionalKey(
    Schema.Struct({
      clientId: TrimmedNonEmptyString,
      clientSecret: Schema.optionalKey(McpValueWrite),
    }),
  ),
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

interface HostResources {
  readonly cpuCount: number;
  readonly cpuUtilization: number | null;
  readonly availableMemoryBytes: number;
  readonly totalMemoryBytes: number;
  readonly diskFreeBytes?: number | null;
}

export function environmentTools(deps: EnvironmentToolsDeps): McpToolDefinition[] {
  const { rpc } = deps;
  const requireProject = (projectId: string) => {
    if (!deps.listProjects().some((project) => project.id === projectId))
      throw new McpToolError("The project was not found.");
  };
  // OpenSeek reads the machine's numbers but rates no pressure, so `pressure` is left out.
  const machine = async () => {
    const snapshot = await call<HostResources>(rpc, "server.getHostResources", {});
    return {
      cpuCount: snapshot.cpuCount,
      cpuUsedPercent: snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
      memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
      memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
      diskFreeGb:
        snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
          ? null
          : gigabytes(snapshot.diskFreeBytes),
    };
  };

  return [
    defineTool({
      name: "openseek_environment_read",
      title: "Read environment",
      description:
        "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
      parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async (input) => {
        await requireThisEnvironment(rpc, input.environmentId);
        const descriptor = await environmentDescriptor(rpc);
        const [settings, load] = await Promise.all([
          readSettings(rpc),
          machine().catch(() => undefined),
        ]);
        return structured({
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          serverVersion: descriptor.serverVersion,
          platform: descriptor.platform,
          preferences: preferences(settings),
          ...(load === undefined ? {} : { machine: load }),
        });
      },
    }),
    defineTool({
      name: "openseek_environment_preferences_update",
      title: "Update environment preferences",
      description:
        "Update environment-wide preferences. Live full-access or default caller thread only. Omitted fields are unchanged; `customInstructions: ''` clears it.",
      parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget, ...PreferenceFields }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async ({ environmentId, ...patch }, caller) => {
        await requireThisEnvironment(rpc, environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        return structured(preferences(await updateSettings(rpc, patch)));
      },
    }),
    defineTool({
      name: "openseek_mcp_servers_read",
      title: "Read MCP servers",
      description:
        "List the MCP servers this environment gives agents, or with `projectId` that project's own entries. A secret shows as `{ stored }`.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        projectId: Schema.optional(ProjectId),
      }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async ({ environmentId, projectId }) => {
        await requireThisEnvironment(rpc, environmentId);
        const settings = await readSettings(rpc);
        if (projectId === undefined) return structured(mcpServersView(settings.mcpServers));
        requireProject(projectId);
        return structured(mcpServersView(settings.projectSettingsOverrides[projectId]?.mcpServers ?? {}));
      },
    }),
    defineTool({
      name: "openseek_mcp_server_update",
      title: "Update MCP server",
      description:
        "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project only; there `{ enabled }` alone switches the environment's server.",
      parameters: Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        projectId: Schema.optional(ProjectId),
        name: McpServerName,
        server: Schema.NullOr(McpServerWrite),
      }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async ({ environmentId, projectId, name, server }, caller) => {
        await requireThisEnvironment(rpc, environmentId);
        requireEnvironmentWriter(deps.caller, caller);
        const current = await readSettings(rpc);
        if (projectId !== undefined) {
          requireProject(projectId);
          const overrides = current.projectSettingsOverrides[projectId];
          const servers = { ...overrides?.mcpServers };
          if (server === null) delete servers[name];
          else servers[name] = projectServerEntry(server, servers[name], current.mcpServers[name], deps.consumeSecret);
          const { mcpServers: _previous, ...rest } = overrides ?? {};
          const entry = Object.keys(servers).length > 0 ? { ...rest, mcpServers: servers } : rest;
          // A project's override set is replaced whole, so the rest of it goes back as it was.
          const saved = await updateSettings(rpc, {
            projectSettingsOverrides: {
              [projectId]: Object.keys(entry).length > 0 ? entry : null,
            },
          } as ServerSettingsPatch);
          return structured(mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {}));
        }
        const config = server === null ? null : mcpServerConfig(server, current.mcpServers[name], deps.consumeSecret);
        const saved = await updateSettings(rpc, { mcpServers: { [name]: config } } as ServerSettingsPatch);
        return structured(mcpServersView(saved.mcpServers));
      },
    }),
  ];
}
