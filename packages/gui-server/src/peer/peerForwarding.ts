// Adapted from pingdotgg/t3code apps/server/src/peer/PeerForwarding.ts and
// apps/server/src/mcp/McpToolAccess.ts (routed)@962ed9cb (MIT). See NOTICE.
//
// A tool that takes `environmentId` runs in that linked environment when it names one: the
// tool's own checks run here first, then the same call goes to the peer's /mcp with the
// caller's modes as `T3-Mode-Limit`, and the peer holds it to the link's access.
import { createHash } from "node:crypto";

import { linkOriginIsFenced, type OrchestrationV2LinkOrigin } from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import type { McpCaller, McpToolDefinition, McpToolOutput } from "../mcp/server.ts";
import { McpToolError } from "../mcp/server.ts";
import { clientModeCeiling, runtimeModeRank } from "../mcp/toolkits/threadAccess.ts";
import type { PeerLinks } from "./peerLinks.ts";
import { type PeerCallLimits, type PeerCallSender, PeerMcpError, type PeerMcpClient } from "./peerMcpClient.ts";

// Match local waits: return before MCP client timeouts and a relay's ~100 s idle drop.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;

const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);

/** What an agent hears when it names another machine while the beta is off here. */
export const LINKED_ENVIRONMENTS_OFF =
  "Linked environments is off on this machine, so no tool can act on another machine. Leave out environmentId to work here; the user can turn it on in Settings → Labs.";

const NOT_LISTED =
  "Not listed: not linked yet. Ask the user to link it in Settings → Environments with a pairing code from that machine's Sharing & access.";

export interface PeerForwardingThread {
  readonly id: string;
  readonly title: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly linkOrigin?: unknown;
}

export interface PeerForwardingOptions {
  readonly links: PeerLinks;
  readonly mcp: PeerMcpClient;
  readonly environmentId: () => string;
  /** The calling thread, when the caller is one. */
  readonly thread: (threadId: string) => PeerForwardingThread | undefined;
}

/** Everything an agent may know about a link. */
export interface EnvironmentLinksResult {
  readonly environmentId: string;
  readonly links: ReadonlyArray<{
    environmentId: string;
    label: string;
    status: string;
    access: string;
    expiresAt: string;
    lastError: string | null;
  }>;
  readonly notListed: string;
}

export class PeerForwarding {
  constructor(private readonly options: PeerForwardingOptions) {}

  /** The linked environment `environmentId` names, or undefined when it names this one (or none). */
  remoteTarget(environmentId: unknown): string | undefined {
    if (typeof environmentId !== "string" || environmentId === this.options.environmentId()) return undefined;
    return environmentId;
  }

  /**
   * The caller's limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential. Work a link started never uses this environment's links, since the peer
   * would see this environment's session instead of that link, and its fence could not hold.
   */
  private forwardingCaller(caller: McpCaller): { limits: PeerCallLimits; sender?: PeerCallSender } {
    if (caller.client !== undefined) {
      if (caller.client.linked) {
        throw new McpToolError(
          `This call came through a link from ${caller.client.label}, so it cannot use this environment's links. Act on this environment only.`,
        );
      }
      return { limits: clientModeCeiling(caller.client) };
    }
    const thread = this.options.thread(caller.threadId);
    if (thread === undefined) throw new McpToolError("The calling thread was not found.");
    const origin = thread.linkOrigin as OrchestrationV2LinkOrigin | undefined;
    if (origin !== undefined && linkOriginIsFenced(origin)) {
      throw new McpToolError(
        `This work was started from ${origin.label} through a linked environment, so it cannot use this environment's links. A link paired with full access is not limited this way.`,
      );
    }
    return {
      limits: { runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode } as PeerCallLimits,
      sender: { environmentId: this.options.environmentId(), threadId: thread.id, title: thread.title },
    };
  }

  /**
   * The linked environment refuses a mode above the link's access too, but as "broader than parent
   * mode", which misleads when the parent here is broader.
   */
  private assertWithinLinkAccess(environmentId: string, requested: unknown) {
    if (typeof requested !== "string" || !RUNTIME_MODES.has(requested)) return;
    const link = this.options.links.get(environmentId);
    if (link === undefined || Date.parse(link.expiresAt) <= Date.now()) return;
    if (link.access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(link.access)) return;
    throw new McpToolError(
      `Linked environment "${link.label}" was linked with ${link.access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${link.access}, or link it again with broader access.`,
    );
  }

  /**
   * Every caller here reaches the peer as the one link session, so a retry key is scoped to its
   * caller before it leaves: two agents here reusing a key never collide there.
   */
  private scopedRequestId(caller: McpCaller, clientRequestId: string): string {
    const namespace = caller.client !== undefined ? `client:${caller.client.sessionId}` : `thread:${caller.threadId}`;
    return `fwd:${createHash("sha256").update(`${namespace}\n${clientRequestId}`).digest("hex")}`;
  }

  /** Runs `tool` with raw `args` in the linked environment `target`. */
  async call(tool: McpToolDefinition, target: string, args: Record<string, unknown>, caller: McpCaller): Promise<McpToolOutput> {
    if (!this.options.links.enabled()) throw new McpToolError(LINKED_ENVIRONMENTS_OFF);
    const { limits, sender } = this.forwardingCaller(caller);
    const { environmentId: _target, ...rest } = args;
    const forwarded: Record<string, unknown> = { ...rest };
    this.assertWithinLinkAccess(target, forwarded.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(forwarded.attachments) && forwarded.attachments.length > 0) {
      throw new McpToolError("A launch in a linked environment cannot carry attachments yet.");
    }
    if (typeof forwarded.clientRequestId === "string") {
      forwarded.clientRequestId = this.scopedRequestId(caller, forwarded.clientRequestId);
    }
    if (/_thread_wait$/.test(tool.name)) {
      const asked = typeof forwarded.timeoutMs === "number" ? forwarded.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
      forwarded.timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, asked));
    }
    try {
      const result = await this.options.mcp.call({
        environmentId: target,
        tool: peerToolName(tool.name),
        arguments: forwarded,
        limits,
        ...(sender === undefined ? {} : { sender }),
      });
      const structured =
        result.structured !== null && typeof result.structured === "object"
          ? (result.structured as Record<string, unknown>)
          : { text: result.text };
      return { structured };
    } catch (cause) {
      if (cause instanceof PeerMcpError) throw new McpToolError(cause.message);
      throw cause;
    }
  }

  /** The environments this one links to, as an agent sees them. */
  async links(caller: McpCaller): Promise<EnvironmentLinksResult> {
    this.forwardingCaller(caller);
    if (!this.options.links.enabled()) throw new McpToolError(LINKED_ENVIRONMENTS_OFF);
    const listed = await this.options.links.list();
    return {
      environmentId: this.options.environmentId(),
      links: listed.map((link) => ({
        environmentId: link.environmentId,
        label: link.label,
        status: link.status,
        access: link.access,
        expiresAt: link.expiresAt,
        lastError: link.lastError,
      })),
      notListed: NOT_LISTED,
    };
  }
}

/**
 * OpenSeek names its tools `openseek_*`; a T3 Code peer serves the same tools as `t3_*`, and an
 * OpenSeek peer answers to both, so the call goes out under the upstream name.
 */
export function peerToolName(name: string): string {
  return name.startsWith("openseek_") ? `t3_${name.slice("openseek_".length)}` : name;
}

/** `openseek_environment_links`: the linked environments, for agents (upstream t3_environment_links). */
export function environmentLinkTools(forwarding: PeerForwarding): McpToolDefinition[] {
  return [
    {
      name: "openseek_environment_links",
      title: "List linked environments",
      description:
        "List linked environments (the user's other machines) and whether each answers now. Pass one's `environmentId` to a tool that takes `environmentId` to act there. Expired: ask the user to link it again in Settings → Environments.",
      parameters: Schema.Struct({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      capability: "orchestration",
      handler: async (_input: never, caller: McpCaller) => ({ structured: { ...(await forwarding.links(caller)) } }),
    },
  ];
}
