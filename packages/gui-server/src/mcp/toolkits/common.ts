// Shared pieces of the ported built-in toolkits (upstream apps/server/src/mcp/McpToolAccess.ts and
// threadAccess.ts @962ed9cb): tool definitions, upstream's default annotations, the caller checks
// that environment writes need, and RPC calls whose failures read as tool errors.
import { ServerSettings, ServerSettingsPatch } from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import {
  type McpCaller,
  type McpCapability,
  type McpToolDefinition,
  McpToolError,
  type McpToolOutput,
  type RpcCall,
} from "../server.ts";
import { clientModeCeiling } from "./threadAccess.ts";

/** What a toolkit needs to know about the thread that calls it. */
export interface CallerModes {
  readonly projectId: string | null;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  /** Unarchived and with an active run, as upstream's live caller check asks. */
  readonly live: boolean;
}

/** The calling thread's modes, or null when the thread is gone. */
export type CallerLookup = (threadId: string) => CallerModes | null;

interface ToolDefinition<A> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  // biome-ignore lint/suspicious/noExplicitAny: each tool decodes its own input schema.
  readonly parameters: Schema.Codec<A, any>;
  readonly annotations: McpToolDefinition["annotations"];
  readonly capability: McpCapability;
  readonly handler: (input: A, caller: McpCaller) => Promise<McpToolOutput>;
}

/** A tool whose handler is typed by its parameters. */
export function defineTool<A>(definition: ToolDefinition<A>): McpToolDefinition {
  return definition as unknown as McpToolDefinition;
}

/** Upstream's effect/ai Tool annotations, with that library's defaults for the ones a tool leaves out. */
export function hints(options: {
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
}): McpToolDefinition["annotations"] {
  return {
    readOnlyHint: options.readOnly ?? false,
    destructiveHint: options.destructive ?? true,
    idempotentHint: options.idempotent ?? false,
    openWorldHint: options.openWorld ?? true,
  };
}

export const structured = (value: Record<string, unknown>): McpToolOutput => ({ structured: value });

const FULL_ACCESS_REQUIRED =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";

/** Upstream's writesEnvironment check: a live calling thread in full-access/default modes. */
export function requireEnvironmentWriter(lookup: CallerLookup, caller: McpCaller): CallerModes {
  if (caller.client !== undefined) {
    // A client (or a linked environment) writes at most at what it was approved with.
    const limits = clientModeCeiling(caller.client);
    if (caller.client.access === "read-only" || limits.runtimeMode !== "full-access" || limits.interactionMode !== "default")
      throw new McpToolError(FULL_ACCESS_REQUIRED);
    return { projectId: null, ...limits, live: true };
  }
  const modes = lookup(caller.threadId);
  if (!modes?.live) throw new McpToolError("The calling provider no longer owns an active thread run.");
  if (modes.runtimeMode !== "full-access" || modes.interactionMode !== "default")
    throw new McpToolError(FULL_ACCESS_REQUIRED);
  return modes;
}

/** The text of an RPC failure: a tagged error's message or detail, else the error itself. */
export function failureText(cause: unknown): string {
  if (cause instanceof McpToolError) return cause.message;
  if (cause && typeof cause === "object") {
    const { message, detail } = cause as { message?: unknown; detail?: unknown };
    if (typeof detail === "string" && detail !== "") return detail;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(cause);
}

/** Calls an RPC method in process; a failure becomes the tool's error text. */
export async function call<T>(rpc: RpcCall, method: string, payload: unknown): Promise<T> {
  try {
    return await rpc<T>(method, payload);
  } catch (cause) {
    throw new McpToolError(failureText(cause));
  }
}

interface EnvironmentDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly serverVersion: string;
  readonly platform: { readonly os: string; readonly arch: string };
}

export async function environmentDescriptor(rpc: RpcCall): Promise<EnvironmentDescriptor> {
  const config = await call<{ environment: EnvironmentDescriptor }>(rpc, "server.getConfig", {});
  return config.environment;
}

/**
 * `environmentId` names a linked environment upstream. OpenSeek has none, so only its own id (or
 * none) is accepted.
 */
export async function requireThisEnvironment(rpc: RpcCall, environmentId: string | undefined) {
  if (environmentId === undefined) return;
  const own = (await environmentDescriptor(rpc)).environmentId;
  if (environmentId !== own)
    throw new McpToolError(
      `OpenSeek has no linked environments; ${environmentId.slice(0, 128)} is not this environment (${own}). Omit environmentId.`,
    );
}

const decodeSettings = Schema.decodeUnknownSync(Schema.toCodecJson(ServerSettings));
const encodePatch = Schema.encodeSync(Schema.toCodecJson(ServerSettingsPatch));

/** The environment's settings, sensitive MCP values redacted as the wire carries them. */
export async function readSettings(rpc: RpcCall): Promise<ServerSettings> {
  return decodeSettings(await call(rpc, "server.getSettings", {}));
}

/** Applies a settings patch as a client would; returns the settings it saved. */
export async function updateSettings(rpc: RpcCall, patch: ServerSettingsPatch): Promise<ServerSettings> {
  await call(rpc, "server.updateSettings", { patch: encodePatch(patch) });
  return readSettings(rpc);
}
