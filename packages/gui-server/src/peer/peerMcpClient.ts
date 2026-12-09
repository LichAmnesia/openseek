// Calls a linked environment's MCP tools as this environment's outside agent (upstream
// apps/server/src/peer/PeerMcpClient.ts @962ed9cb): a minimal streamable-HTTP JSON client for the
// peer's /mcp. Each call carries the calling agent's limits in `T3-Mode-Limit`, so the peer
// enforces the narrower of those and the link's own access, and names the thread here it is made
// for in `T3-Sender-Thread`. A 401 means the peer no longer accepts the link ("expired").
import { PeerLinkError } from "@openseek-gui/contracts";

import { LINK_CLIENT_NAME_PREFIX, type PeerLinks, type ResolvedPeerLink } from "./peerLinks.ts";

/** The MCP protocol version a T3 Code `/mcp` registers; OpenSeek's accepts it too. */
export const PEER_MCP_PROTOCOL_VERSION = "2025-06-18";
export const MODE_LIMIT_HEADER = "t3-mode-limit";
export const SENDER_THREAD_HEADER = "t3-sender-thread";
export const LINK_EXPIRES_AT_HEADER = "t3-link-expires-at";
export const LINK_LABEL_HEADER = "t3-link-label";
/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode: "default" | "plan";
}

/** The thread here a call is made for. */
export interface PeerCallSender {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export type PeerMcpFailureCode =
  /** The peer no longer accepts the link (401), or the link expired here. */
  | "expired"
  /** No address answered as this peer; nothing was sent. */
  | "unreachable"
  /** The link is unknown here, or the request was malformed. */
  | "invalid_request"
  /** Linked environments is off there (403), or the peer cannot keep a linked agent's limits. */
  | "refused"
  /** A 5xx: a tunnel or proxy speaking for a peer that is down; see `toolRequestSent`. */
  | "gateway"
  /** The connection dropped after the tool request left; it may have run there. */
  | "reply_lost"
  /** The peer answered in a shape this client does not understand. */
  | "protocol"
  /** The tool ran and reported an error. */
  | "tool_error";

/** Why a call to a peer failed, in words an agent or user can act on. Never carries the token. */
export class PeerMcpError extends Error {
  constructor(
    readonly code: PeerMcpFailureCode,
    message: string,
    readonly toolRequestSent = false,
  ) {
    super(message);
    this.name = "PeerMcpError";
  }
}

export interface PeerToolResult {
  /** The tool's `structuredContent`, when it sent one. */
  readonly structured: unknown;
  /** The text parts of its content, joined. */
  readonly text: string;
  readonly content: ReadonlyArray<Record<string, unknown>>;
}

export interface PeerToolInfo {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: Record<string, unknown>;
}

export interface PeerMcpClientOptions {
  readonly links: PeerLinks;
  /** This environment's label, sent as `T3-Link-Label` so the peer follows a rename here. */
  readonly selfLabel: () => string;
  readonly fetch?: typeof fetch;
  /** How long the handshake may take; a tool call itself is not bounded here. */
  readonly handshakeTimeoutMs?: number;
}

const NOTHING_SENT = "The call did not run there. Retry once in a moment; if it fails again, tell the user instead of retrying.";
const OUTCOME_UNKNOWN =
  "The call may still have run there. Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown.";
const NO_LONGER_ACCEPTED = "The linked environment no longer accepts this link. It may have been revoked there; link it again.";
const OFF_THERE = "The linked environment has Linked environments turned off. Turn it on in its Settings → Labs.";

/** The body of an MCP response: JSON, or a single server-sent event carrying JSON. */
const responseJson = (contentType: string | null, text: string) =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

/** `<environmentId>/<threadId>/<title>`, each URI-encoded. */
export function senderThreadHeader(sender: PeerCallSender): string {
  return [sender.environmentId, sender.threadId, Array.from(sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join("")]
    .map((part) => encodeURIComponent(part.toWellFormed()))
    .join("/");
}

function fromLinkError(error: PeerLinkError): PeerMcpError {
  switch (error.reason) {
    case "unreachable":
      return new PeerMcpError(
        "unreachable",
        `${error.message} It may be offline or asleep, or its address may have changed, and the call did not run there.`,
      );
    case "expired":
      return new PeerMcpError("expired", error.message);
    case "unknown_link":
      return new PeerMcpError("invalid_request", error.message);
    case "incompatible":
    case "disabled":
      return new PeerMcpError("refused", error.message);
    default:
      return new PeerMcpError("protocol", error.message);
  }
}

export class PeerMcpClient {
  private readonly options: PeerMcpClientOptions;
  private readonly fetchImpl: typeof fetch;
  /** One MCP session per peer and address; `null` for a stateless peer that names none. */
  private readonly sessions = new Map<string, string | null>();
  private nextId = 1;

  constructor(options: PeerMcpClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private post(resolved: ResolvedPeerLink, body: unknown, headers: Record<string, string>, timeoutMs?: number) {
    return this.fetchImpl(`${resolved.url}/mcp`, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${resolved.token}`,
        ...headers,
      },
      body: JSON.stringify(body),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  }

  /** A peer that renews a used link says when it now ends; one that does not sends nothing. */
  private recordExpiry(resolved: ResolvedPeerLink, response: Response) {
    const header = response.headers.get(LINK_EXPIRES_AT_HEADER);
    if (header !== null) this.options.links.recordExpiry(resolved.link.environmentId, header);
  }

  private statusFailure(status: number, toolRequestSent: boolean): PeerMcpError | undefined {
    if (status === 401) return new PeerMcpError("expired", NO_LONGER_ACCEPTED, toolRequestSent);
    if (status === 403) return new PeerMcpError("refused", OFF_THERE, toolRequestSent);
    if (status >= 500) {
      return new PeerMcpError(
        "gateway",
        `The linked environment's address answered HTTP ${status}. That is usually a tunnel or proxy in front of it reporting that it is down, restarting, or took too long. ${toolRequestSent ? OUTCOME_UNKNOWN : NOTHING_SENT}`,
        toolRequestSent,
      );
    }
    return undefined;
  }

  private async openSession(resolved: ResolvedPeerLink, headers: Record<string, string>): Promise<string | null> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? 10_000;
    try {
      const initialized = await this.post(
        resolved,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: { protocolVersion: PEER_MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "openseek-peer", version: "1" } },
        },
        headers,
        timeoutMs,
      );
      await initialized.body?.cancel();
      const failure = this.statusFailure(initialized.status, false);
      if (failure) throw failure;
      if (initialized.status !== 200) {
        throw new PeerMcpError("protocol", `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`);
      }
      this.recordExpiry(resolved, initialized);
      const sessionId = initialized.headers.get("mcp-session-id");
      const notified = await this.post(
        resolved,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}), "mcp-protocol-version": PEER_MCP_PROTOCOL_VERSION },
        timeoutMs,
      );
      await notified.body?.cancel();
      const notifiedFailure = this.statusFailure(notified.status, false);
      if (notifiedFailure) throw notifiedFailure;
      return sessionId;
    } catch (cause) {
      if (cause instanceof PeerMcpError) throw cause;
      throw new PeerMcpError(
        "unreachable",
        `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOTHING_SENT}`,
      );
    }
  }

  /** Sends one JSON-RPC request in an initialized session, renewing the session once on a 404. */
  private async request(
    environmentId: string,
    method: string,
    params: Record<string, unknown>,
    extraHeaders: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
    const { links } = this.options;
    let resolved: ResolvedPeerLink;
    try {
      resolved = await links.resolve(environmentId);
    } catch (cause) {
      if (cause instanceof PeerLinkError) {
        const failure = fromLinkError(cause);
        if (failure.code !== "unreachable") links.recordOutcome(environmentId, { error: failure.message });
        throw failure;
      }
      throw cause;
    }
    const sessionKey = `${environmentId} ${resolved.url}`;
    const send = async (sessionId: string | null) => {
      try {
        return await this.fetchImpl(`${resolved.url}/mcp`, {
          method: "POST",
          redirect: "manual",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: `Bearer ${resolved.token}`,
            ...extraHeaders,
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
            "mcp-protocol-version": PEER_MCP_PROTOCOL_VERSION,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
          ...(signal ? { signal } : {}),
        });
      } catch {
        // Past the handshake, so the request left before the transport dropped.
        throw new PeerMcpError("reply_lost", `The connection to the linked environment dropped before its reply arrived. ${OUTCOME_UNKNOWN}`, true);
      }
    };
    try {
      let sessionId = this.sessions.get(sessionKey);
      if (sessionId === undefined) {
        sessionId = await this.openSession(resolved, extraHeaders);
        this.sessions.set(sessionKey, sessionId);
      }
      let response = await send(sessionId);
      if (response.status === 404) {
        // The peer keeps sessions in memory, so a restart there answers 404: start a new one.
        await response.body?.cancel();
        const renewed = await this.openSession(resolved, extraHeaders);
        this.sessions.set(sessionKey, renewed);
        response = await send(renewed);
      }
      const failure = this.statusFailure(response.status, true);
      if (failure) {
        await response.body?.cancel();
        if (failure.code === "expired") this.sessions.delete(sessionKey);
        throw failure;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new PeerMcpError("protocol", `The linked environment answered HTTP ${response.status}.`, true);
      }
      this.recordExpiry(resolved, response);
      let body: unknown;
      try {
        body = JSON.parse(responseJson(response.headers.get("content-type"), await response.text()));
      } catch {
        throw new PeerMcpError("protocol", "The linked environment answered in an unexpected shape.", true);
      }
      if (body === null || typeof body !== "object") {
        throw new PeerMcpError("protocol", "The linked environment answered in an unexpected shape.", true);
      }
      links.recordOutcome(environmentId, { error: null });
      return body as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    } catch (cause) {
      // Listing checks again whether the peer answers, so a transport failure is not stored.
      if (cause instanceof PeerMcpError && cause.code !== "unreachable" && cause.code !== "gateway" && cause.code !== "reply_lost") {
        links.recordOutcome(environmentId, { error: cause.message });
      }
      throw cause;
    }
  }

  private limitHeaders(limits: PeerCallLimits | undefined, sender: PeerCallSender | undefined): Record<string, string> {
    return {
      ...(limits ? { [MODE_LIMIT_HEADER]: `${limits.runtimeMode}/${limits.interactionMode}` } : {}),
      ...(sender ? { [SENDER_THREAD_HEADER]: senderThreadHeader(sender) } : {}),
      // The peer keeps the name this environment paired with; this one follows a rename.
      [LINK_LABEL_HEADER]: encodeURIComponent(`${LINK_CLIENT_NAME_PREFIX}${this.options.selfLabel()}`.toWellFormed()),
    };
  }

  /** The tools the linked environment offers this link. */
  async listTools(environmentId: string, options: { limits?: PeerCallLimits; signal?: AbortSignal } = {}): Promise<PeerToolInfo[]> {
    const body = await this.request(environmentId, "tools/list", {}, this.limitHeaders(options.limits, undefined), options.signal);
    if (body.error !== undefined) throw new PeerMcpError("invalid_request", body.error.message, true);
    const tools = body.result?.tools;
    if (!Array.isArray(tools)) throw new PeerMcpError("protocol", "The linked environment returned no tool list.", true);
    return tools.filter((tool): tool is PeerToolInfo => tool !== null && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string");
  }

  /** Calls `tool` on the peer. A tool's own error rejects with code "tool_error". */
  async call(input: {
    readonly environmentId: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
    readonly limits: PeerCallLimits;
    readonly sender?: PeerCallSender;
    readonly signal?: AbortSignal;
  }): Promise<PeerToolResult> {
    const body = await this.request(
      input.environmentId,
      "tools/call",
      { name: input.tool, arguments: input.arguments },
      this.limitHeaders(input.limits, input.sender),
      input.signal,
    );
    if (body.error !== undefined) throw new PeerMcpError("invalid_request", body.error.message, true);
    const result = body.result;
    if (result === undefined || !Array.isArray(result.content)) {
      throw new PeerMcpError("protocol", "The linked environment returned no result.", true);
    }
    const content = (result.content as unknown[]).filter(
      (part): part is Record<string, unknown> => part !== null && typeof part === "object",
    );
    const text = content.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
    if (result.isError === true) {
      // A refusal keeps the peer's own message (T3 Code sends `{code, message}` JSON).
      let message = text || "The linked environment refused the call.";
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === "string") message = parsed.message;
      } catch {
        // Plain text.
      }
      throw new PeerMcpError("tool_error", message, true);
    }
    return { structured: result.structuredContent, text, content };
  }

  /** Forgets cached MCP sessions, e.g. after unlinking. */
  forget(environmentId: string): void {
    for (const key of this.sessions.keys()) if (key.startsWith(`${environmentId} `)) this.sessions.delete(key);
  }
}

export function createPeerMcpClient(options: PeerMcpClientOptions): PeerMcpClient {
  return new PeerMcpClient(options);
}
