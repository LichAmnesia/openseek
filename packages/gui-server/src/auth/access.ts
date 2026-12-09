// Who may reach this environment from another machine, as upstream's PairingGrantStore and
// SessionStore keep it. The server trusts callers on this machine (loopback) as before; a caller
// from the network needs a browser session, which only a one-time pairing link can start.
//   - A pairing link is a short code shown once at creation. Only its hash is kept; it expires
//     after a few minutes and is consumed by the first successful exchange.
//   - A session is a random cookie token; only its hash is kept. Revoking it closes its sockets.
//   - "Network access" (listening beyond 127.0.0.1) is off until the user turns it on.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  type AuthMcpClientAccess,
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  authScopeResponse,
  mcpApprovalCode,
  mcpClientScopes,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  parseMcpApprovalCode,
} from "@openseek-gui/contracts";

export const PAIRING_LINK_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
/** An agent's (or a linked environment's) bearer session, as upstream's MCP_CLIENT_SESSION_TTL. */
export const MCP_CLIENT_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
/** A peer link renews on use, at most this often. */
const PEER_LINK_RENEWAL_STEP_MS = 24 * 60 * 60_000;

/** Links with these subjects approve one agent sign-in (or link) and are never a browser's. */
export const MCP_APPROVAL_SUBJECT_PREFIX = "mcp-approval:";
export const PEER_LINK_PAIRING_SUBJECT_PREFIX = `${MCP_APPROVAL_SUBJECT_PREFIX}peer-link:`;
const MCP_CLIENT_SUBJECT = "mcp-client";
const ACCESS_LEVELS: readonly AuthMcpClientAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];

export type ExposureMode = "local-only" | "network-accessible";

export interface ClientMetadata {
  readonly label?: string;
  readonly ipAddress?: string;
  readonly userAgent?: string;
  readonly deviceType?: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
  readonly os?: string;
  readonly browser?: string;
}

interface StoredLink {
  readonly id: string;
  readonly hash: string;
  readonly label?: string;
  readonly scopes: readonly string[];
  /** "one-time-token" (a browser or an agent), or an approval subject; absent on older files. */
  readonly subject?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

interface StoredSession {
  readonly id: string;
  readonly hash: string;
  readonly scopes: readonly string[];
  readonly client: ClientMetadata;
  readonly issuedAt: string;
  expiresAt: string;
  lastConnectedAt: string | null;
  /** Set on an agent's bearer session; absent on a browser's cookie session. */
  readonly mcp?: { readonly access: AuthMcpClientAccess; readonly peerLink: boolean };
}

interface AccessFile {
  exposure: ExposureMode;
  links: StoredLink[];
  sessions: StoredSession[];
}

export interface Session {
  readonly id: string;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
}

/** An agent signed in over MCP OAuth: an outside client, or another environment's link. */
export interface McpClientSession {
  readonly sessionId: string;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  readonly peerLink: boolean;
  /** A link's session end, renewed by use. */
  readonly linkExpiresAt?: string;
}

export type AccessEvent =
  | { readonly type: "pairingLinkUpserted"; readonly payload: unknown }
  | { readonly type: "pairingLinkRemoved"; readonly payload: { id: string } }
  | { readonly type: "clientUpserted"; readonly payload: unknown }
  | { readonly type: "clientRemoved"; readonly payload: { sessionId: string } }
  | { readonly type: "exposure"; readonly payload: { mode: ExposureMode } };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

/** A pairing code: PAIRING_CODE_LENGTH characters of PAIRING_CODE_ALPHABET, unbiased. */
export function pairingCode(): string {
  const limit = Math.floor(256 / PAIRING_CODE_ALPHABET.length) * PAIRING_CODE_ALPHABET.length;
  let code = "";
  while (code.length < PAIRING_CODE_LENGTH) {
    for (const byte of randomBytes(PAIRING_CODE_LENGTH)) {
      if (byte >= limit) continue;
      code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
      if (code.length === PAIRING_CODE_LENGTH) break;
    }
  }
  return code;
}

const normalizeCode = (credential: string) => credential.trim().toUpperCase().replace(/[\s-]/g, "");
/** How a credential is hashed: an approval code keeps its prefix, any other code is normalized. */
const credentialKey = (credential: string) => parseMcpApprovalCode(credential)?.code ?? normalizeCode(credential);
const isApprovalSubject = (subject: string | undefined) => subject?.startsWith(MCP_APPROVAL_SUBJECT_PREFIX) === true;
/** The level an approval link's subject names, or undefined for a plain link. */
const approvalLevel = (subject: string | undefined): AuthMcpClientAccess | undefined => {
  const level = subject?.startsWith(MCP_APPROVAL_SUBJECT_PREFIX) ? subject.slice(MCP_APPROVAL_SUBJECT_PREFIX.length) : undefined;
  return ACCESS_LEVELS.find((candidate) => candidate === level);
};

export class AccessStore {
  private data: AccessFile = { exposure: "local-only", links: [], sessions: [] };
  private readonly listeners = new Set<(event: AccessEvent) => void>();
  private readonly connections = new Map<string, number>();
  private revisionValue = 0;
  private otherRevocations = 0;

  constructor(
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AccessFile>;
        this.data = {
          exposure: parsed.exposure === "network-accessible" ? "network-accessible" : "local-only",
          links: Array.isArray(parsed.links) ? parsed.links : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        };
      } catch {
        // An unreadable file starts over: nobody is paired.
      }
    }
    this.prune();
  }

  get revision(): number {
    return this.revisionValue;
  }

  /** Set by a managed policy that keeps other devices out: network access stays off. */
  remoteDenial?: string;

  get exposure(): ExposureMode {
    return this.remoteDenial ? "local-only" : this.data.exposure;
  }

  setExposure(mode: ExposureMode): void {
    if (mode === "network-accessible" && this.remoteDenial) throw new Error(this.remoteDenial);
    if (this.data.exposure === mode) return;
    this.data.exposure = mode;
    this.save();
    this.emit({ type: "exposure", payload: { mode } });
  }

  onChange(listener: (event: AccessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A new one-time pairing link; the credential is returned here and never again. */
  // With `access`, the code approves one agent sign-in at that level (`AUTO-…`), or with
  // purpose "peer-link" one link from another environment (a plain code); upstream issuePairingCredential.
  createPairingLink(input: { label?: string; scopes?: readonly string[]; access?: AuthMcpClientAccess; purpose?: "peer-link" } = {}) {
    this.prune();
    const allowed = new Set<string>(AuthStandardClientScopes);
    const scopes = (input.access ? mcpClientScopes(input.access) : (input.scopes ?? AuthStandardClientScopes)).filter((scope) => allowed.has(scope));
    if (scopes.length === 0) throw new AccessError(400, "invalid_scopes", "A pairing link needs at least one scope.");
    const peerLink = input.purpose === "peer-link" && input.access !== undefined;
    const subject = !input.access
      ? "one-time-token"
      : peerLink
        ? `${PEER_LINK_PAIRING_SUBJECT_PREFIX}${input.access}`
        : `${MCP_APPROVAL_SUBJECT_PREFIX}${input.access}`;
    const code = pairingCode();
    const credential = input.access && !peerLink ? mcpApprovalCode(input.access, code) : code;
    const at = this.now();
    const link: StoredLink = {
      id: randomUUID(),
      hash: sha256(credentialKey(credential)),
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
      scopes,
      subject,
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + PAIRING_LINK_TTL_MS).toISOString(),
    };
    this.data.links.push(link);
    this.save();
    // Approval codes are shown once and never listed with the browser links.
    if (!isApprovalSubject(subject)) this.emit({ type: "pairingLinkUpserted", payload: this.linkWire(link) });
    return {
      id: link.id,
      credential,
      ...(link.label ? { label: link.label } : {}),
      expiresAt: link.expiresAt,
      ...(input.access ? { access: input.access } : {}),
      ...(peerLink ? { purpose: "peer-link" as const } : {}),
    };
  }

  /**
   * Spends a pairing code on one agent sign-in at `access` (upstream consumeMcpApprovalCode): a
   * plain one-time code whose scopes cover the level, or an approval code issued for it. Returns
   * the level an approval code names.
   */
  consumeMcpApprovalCode(code: string, access: AuthMcpClientAccess, peerLink = false): AuthMcpClientAccess {
    this.prune();
    const hash = sha256(credentialKey(code));
    const link = this.data.links.find((candidate) => sameHash(candidate.hash, hash));
    const allowedSubject = `${peerLink ? PEER_LINK_PAIRING_SUBJECT_PREFIX : MCP_APPROVAL_SUBJECT_PREFIX}${access}`;
    if (!link || (isApprovalSubject(link.subject) && link.subject !== allowedSubject)) {
      throw new AccessError(400, "unknown_or_used", "This code is unknown, expired or already used.");
    }
    if (!mcpClientScopes(access).every((scope) => link.scopes.includes(scope))) {
      throw new AccessError(400, "insufficient_scope", "This code does not allow that level of access.");
    }
    this.data.links = this.data.links.filter((candidate) => candidate !== link);
    this.save();
    if (!isApprovalSubject(link.subject)) this.emit({ type: "pairingLinkRemoved", payload: { id: link.id } });
    return approvalLevel(link.subject?.replace("peer-link:", "")) ?? access;
  }

  /** How many times "revoke all others" ran; an approval issued across one is refused. */
  get otherSessionRevocationCount(): number {
    return this.otherRevocations;
  }

  /** A bearer session for an agent that signed in over MCP OAuth (upstream issueMcpClientSession). */
  issueMcpClientSession(input: {
    label: string;
    access: AuthMcpClientAccess;
    peerLink: boolean;
    client: ClientMetadata;
    approvedAtRevocationCount?: number;
  }): { sessionId: string; token: string; expiresAt: string } {
    if (input.approvedAtRevocationCount !== undefined && input.approvedAtRevocationCount !== this.otherRevocations) {
      throw new AccessError(400, "invalid_credential", "Access was revoked while this sign-in waited.");
    }
    const token = randomBytes(32).toString("base64url");
    const at = this.now();
    const stored: StoredSession = {
      id: randomUUID(),
      hash: sha256(token),
      scopes: mcpClientScopes(input.access),
      client: { ...input.client, label: input.label, deviceType: "bot" },
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + MCP_CLIENT_SESSION_TTL_MS).toISOString(),
      lastConnectedAt: null,
      mcp: { access: input.access, peerLink: input.peerLink },
    };
    this.data.sessions.push(stored);
    this.save();
    this.emit({ type: "clientUpserted", payload: this.sessionWire(stored, null) });
    return { sessionId: stored.id, token, expiresAt: stored.expiresAt };
  }

  /** The agent a bearer token names, or null; a link's session renews as it is used. */
  authenticateMcpClient(token: string | null | undefined): McpClientSession | null {
    if (!token) return null;
    const hash = sha256(token);
    const stored = this.data.sessions.find((candidate) => sameHash(candidate.hash, hash));
    if (!stored?.mcp || Date.parse(stored.expiresAt) <= this.now()) return null;
    const client = {
      sessionId: stored.id,
      label: stored.client.label ?? "MCP client",
      access: stored.scopes.includes(AuthOrchestrationOperateScope) ? stored.mcp.access : ("read-only" as const),
      peerLink: stored.mcp.peerLink,
    };
    if (!stored.mcp.peerLink) return client;
    const renewed = this.now() + MCP_CLIENT_SESSION_TTL_MS;
    if (renewed - Date.parse(stored.expiresAt) >= PEER_LINK_RENEWAL_STEP_MS) {
      stored.expiresAt = new Date(renewed).toISOString();
      this.save();
    }
    return { ...client, linkExpiresAt: stored.expiresAt };
  }

  /** Revokes an agent's bearer token (RFC 7009); false when it names no agent session. */
  revokeMcpClientToken(token: string): boolean {
    const hash = sha256(token);
    const stored = this.data.sessions.find((candidate) => sameHash(candidate.hash, hash));
    return stored?.mcp !== undefined && this.revokeSession(stored.id);
  }

  revokePairingLink(id: string): boolean {
    const before = this.data.links.length;
    this.data.links = this.data.links.filter((link) => link.id !== id);
    if (this.data.links.length === before) return false;
    this.save();
    this.emit({ type: "pairingLinkRemoved", payload: { id } });
    return true;
  }

  /** Consumes a pairing credential for a new session; throws when it is unknown, used or expired. */
  exchange(credential: string, client: ClientMetadata): { session: Session; token: string } {
    this.prune();
    const hash = sha256(credentialKey(credential));
    const link = this.data.links.find((candidate) => !isApprovalSubject(candidate.subject) && sameHash(candidate.hash, hash));
    if (!link) throw new AccessError(401, "invalid_credential", "This pairing link is invalid, expired or already used.");
    this.data.links = this.data.links.filter((candidate) => candidate !== link);
    const token = randomBytes(32).toString("base64url");
    const at = this.now();
    const stored: StoredSession = {
      id: randomUUID(),
      hash: sha256(token),
      scopes: link.scopes,
      client: { ...client, ...(link.label && !client.label ? { label: link.label } : {}) },
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + SESSION_TTL_MS).toISOString(),
      lastConnectedAt: null,
    };
    this.data.sessions.push(stored);
    this.save();
    this.emit({ type: "pairingLinkRemoved", payload: { id: link.id } });
    this.emit({ type: "clientUpserted", payload: this.sessionWire(stored, null) });
    return { session: { id: stored.id, scopes: stored.scopes, expiresAt: stored.expiresAt }, token };
  }

  /** The live session a cookie token names, or null. */
  authenticate(token: string | null | undefined): Session | null {
    if (!token) return null;
    const hash = sha256(token);
    const stored = this.data.sessions.find((candidate) => sameHash(candidate.hash, hash));
    // An agent's bearer token is no browser cookie.
    if (!stored || stored.mcp || Date.parse(stored.expiresAt) <= this.now()) return null;
    return { id: stored.id, scopes: stored.scopes, expiresAt: stored.expiresAt };
  }

  revokeSession(sessionId: string): boolean {
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((session) => session.id !== sessionId);
    if (this.data.sessions.length === before) return false;
    this.save();
    this.emit({ type: "clientRemoved", payload: { sessionId } });
    return true;
  }

  /** Revokes every session but `keep`; returns how many went. */
  revokeOthers(keep: string | null): number {
    this.otherRevocations += 1;
    const gone = this.data.sessions.filter((session) => session.id !== keep).map((session) => session.id);
    for (const id of gone) this.revokeSession(id);
    return gone.length;
  }

  /** Counts a socket of a session in or out, for the "connected" flag and last-seen time. */
  connected(sessionId: string, delta: 1 | -1): void {
    const count = Math.max(0, (this.connections.get(sessionId) ?? 0) + delta);
    if (count === 0) this.connections.delete(sessionId);
    else this.connections.set(sessionId, count);
    const stored = this.data.sessions.find((session) => session.id === sessionId);
    if (!stored) return;
    stored.lastConnectedAt = new Date(this.now()).toISOString();
    this.save();
    this.emit({ type: "clientUpserted", payload: this.sessionWire(stored, null) });
  }

  /** Upstream's AuthAccessSnapshot; `current` marks the asking session. */
  snapshot(currentSessionId: string | null = null) {
    this.prune();
    return {
      pairingLinks: this.data.links.filter((link) => !isApprovalSubject(link.subject)).map((link) => this.linkWire(link)),
      clientSessions: this.data.sessions.map((session) => this.sessionWire(session, currentSessionId)),
    };
  }

  private linkWire(link: StoredLink) {
    return {
      id: link.id,
      ...authScopeResponse(link.scopes as never),
      subject: "pairing-link",
      ...(link.label ? { label: link.label } : {}),
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
    };
  }

  private sessionWire(session: StoredSession, currentSessionId: string | null) {
    return {
      sessionId: session.id,
      subject: session.mcp ? MCP_CLIENT_SUBJECT : "browser-client",
      ...authScopeResponse(session.scopes as never),
      method: session.mcp ? "bearer-access-token" : "browser-session-cookie",
      client: session.client,
      issuedAt: session.issuedAt,
      expiresAt: session.expiresAt,
      lastConnectedAt: session.lastConnectedAt,
      connected: this.connections.has(session.id),
      current: session.id === currentSessionId,
    };
  }

  private prune(): void {
    const at = this.now();
    const links = this.data.links.filter((link) => Date.parse(link.expiresAt) > at);
    const sessions = this.data.sessions.filter((session) => Date.parse(session.expiresAt) > at);
    if (links.length === this.data.links.length && sessions.length === this.data.sessions.length) return;
    const goneLinks = this.data.links.filter((link) => !links.includes(link));
    const goneSessions = this.data.sessions.filter((session) => !sessions.includes(session));
    this.data.links = links;
    this.data.sessions = sessions;
    this.save();
    for (const link of goneLinks) this.emit({ type: "pairingLinkRemoved", payload: { id: link.id } });
    for (const session of goneSessions) this.emit({ type: "clientRemoved", payload: { sessionId: session.id } });
  }

  private emit(event: AccessEvent): void {
    this.revisionValue += 1;
    for (const listener of this.listeners) listener(event);
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }
}

export class AccessError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
