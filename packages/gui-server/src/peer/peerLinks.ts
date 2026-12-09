// Links from this environment to others (upstream apps/server/src/peer/PeerLinks.ts @962ed9cb).
// Linking signs this environment in to the peer's /mcp as an outside agent with a pairing code
// from the peer: the same MCP OAuth flow an outside agent uses (register, decide with the pairing
// code, exchange with PKCE), without a browser. Links persist in one JSON file (mode 0600, since
// it holds each link's bearer token). Tokens never leave this module except through `resolve`,
// and are never logged or put in an error message.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  type AuthMcpClientAccess,
  MCP_PEER_LINK_SOFTWARE_ID,
  PeerLinkError,
} from "@openseek-gui/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@openseek-gui/shared/hostClassification";

/** The redirect registered for a link. Nothing listens there: the code comes back in the response. */
export const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "OpenSeek · ";
export const LINKED_ENVIRONMENTS_OFF = "Linked environments is off on this machine. Turn it on in Settings → Labs.";
/** How long a listing waits on a link's addresses; a real call gives a waking peer `probeTimeoutMs`. */
const LIST_PROBE_TIMEOUT_MS = 3_000;
const ACCESS_LEVELS: readonly AuthMcpClientAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];

export type PeerLinkErrorReason = PeerLinkError["reason"];

const linkError = (reason: PeerLinkErrorReason, message: string, answeredAs?: string) =>
  new PeerLinkError({ reason, message, ...(answeredAs === undefined ? {} : { answeredAs }) });

/** The wire form of contracts' `PeerLink` (ISO strings for dates). */
export interface PeerLinkWire {
  readonly environmentId: string;
  readonly label: string;
  readonly urls: readonly string[];
  readonly access: AuthMcpClientAccess;
  readonly linkedAt: string;
  readonly expiresAt: string;
  readonly lastReachedAt: string | null;
  readonly lastError: string | null;
}

export type PeerLinkStatus = "reachable" | "unreachable" | "expired";
export type PeerLinkSummaryWire = PeerLinkWire & { readonly status: PeerLinkStatus };

/** The wire form of contracts' `PeerLinkCreateInput`. */
export interface PeerLinkCreateInputWire {
  readonly url: string;
  readonly alternateUrls?: readonly string[];
  readonly pairingCode: string;
  readonly access: AuthMcpClientAccess;
  readonly expectedEnvironmentId?: string;
  readonly expectedLabel?: string;
}

/** What a peer's `/.well-known/t3/environment` says, as far as linking reads it. */
export interface PeerDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLinkWire;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: Readonly<Record<string, unknown>>;
}

interface StoredLink extends PeerLinkWire {
  readonly token: string;
}

interface StoredFile {
  readonly version: 1;
  readonly links: StoredLink[];
}

export interface PeerLinksOptions {
  /** Where links and their tokens are kept (written with mode 0600). */
  readonly file: string;
  /** Whether the Linked environments beta (Settings → Labs, `linkedEnvironmentsEnabled`) is on. */
  readonly enabled: () => boolean;
  /** This environment's own id and label (the descriptor's). */
  readonly self: () => { readonly environmentId: string; readonly label: string };
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  /** Whether a host is this machine's loopback. Tests serve their peers there, so they narrow it. */
  readonly isOwnLoopback?: (host: string) => boolean;
  /** How long a descriptor probe may take before an address counts as unreachable. */
  readonly probeTimeoutMs?: (origin: string) => number;
}

/** A waking tailnet or relayed peer takes longer than this machine. */
export const defaultProbeTimeoutMs = (origin: string) => (isLocalLoopbackHost(new URL(origin).hostname) ? 3_000 : 10_000);

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing code and then the
 * link's token travel to it, so plain http is accepted only where the network already encrypts:
 * this machine, or a Tailscale address (MagicDNS or fd7a:115c:a1e0::/48). A bare 100.64.0.0/10
 * address is shared CGNAT space too, so it alone does not count (upstream isTailnetHost).
 */
export function peerOrigin(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Never the address as given: it may hold a username, password or query.
    throw linkError("unreachable", "That address is not an http or https address.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw linkError("unreachable", "That address is not an http or https address.");
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    throw linkError(
      "unreachable",
      `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
    );
  }
  return parsed.origin;
}

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
export const linkLimitsHold = (peer: Pick<PeerDescriptor, "capabilities">) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const CERT_CODE = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/;

/** A system or TLS error code in a failed fetch's cause chain, if any. */
function errorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const isTimeout = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the first promise that fulfills; rejects with every reason when all reject. */
async function firstFulfilled<T>(promises: readonly Promise<T>[]): Promise<T> {
  if (promises.length === 0) throw new AggregateError([], "no addresses");
  return Promise.any(promises);
}

function decodeDescriptor(body: unknown): PeerDescriptor | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.environmentId !== "string" || record.environmentId === "") return undefined;
  if (typeof record.label !== "string") return undefined;
  if (record.capabilities === null || typeof record.capabilities !== "object") return undefined;
  return {
    environmentId: record.environmentId,
    label: record.label,
    capabilities: record.capabilities as Record<string, unknown>,
  };
}

const isAccess = (value: unknown): value is AuthMcpClientAccess => ACCESS_LEVELS.includes(value as AuthMcpClientAccess);

function decodeStored(value: unknown): StoredLink | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  const isNullableString = (v: unknown) => v === null || typeof v === "string";
  if (
    typeof r.environmentId !== "string" ||
    typeof r.label !== "string" ||
    !Array.isArray(r.urls) ||
    !r.urls.every((url) => typeof url === "string") ||
    !isAccess(r.access) ||
    typeof r.linkedAt !== "string" ||
    typeof r.expiresAt !== "string" ||
    !isNullableString(r.lastReachedAt) ||
    !isNullableString(r.lastError) ||
    typeof r.token !== "string"
  ) {
    return undefined;
  }
  return {
    environmentId: r.environmentId,
    label: r.label,
    urls: r.urls as string[],
    access: r.access,
    linkedAt: r.linkedAt,
    expiresAt: r.expiresAt,
    lastReachedAt: r.lastReachedAt as string | null,
    lastError: r.lastError as string | null,
    token: r.token,
  };
}

const publicLink = ({ token: _token, ...link }: StoredLink): PeerLinkWire => link;

export class PeerLinks {
  readonly enabled: () => boolean;
  private readonly options: PeerLinksOptions;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly isOwnLoopback: (host: string) => boolean;
  private readonly probeTimeoutMs: (origin: string) => number;
  private links: StoredLink[] | undefined;

  constructor(options: PeerLinksOptions) {
    this.options = options;
    this.enabled = options.enabled;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? fetch;
    this.isOwnLoopback = options.isOwnLoopback ?? isLocalLoopbackHost;
    this.probeTimeoutMs = options.probeTimeoutMs ?? defaultProbeTimeoutMs;
  }

  // ---- storage -------------------------------------------------------------------------------

  private storageError(): PeerLinkError {
    return linkError("storage", "Linked environments could not be read or saved here. The server log has details.");
  }

  private load(): StoredLink[] {
    if (this.links !== undefined) return this.links;
    const file = this.options.file;
    if (!existsSync(file)) {
      this.links = [];
      return this.links;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { links?: unknown };
      const links = Array.isArray(parsed.links) ? parsed.links : [];
      this.links = links.flatMap((entry) => {
        const link = decodeStored(entry);
        return link === undefined ? [] : [link];
      });
      return this.links;
    } catch {
      throw this.storageError();
    }
  }

  private save(links: StoredLink[]): void {
    const file = this.options.file;
    const body: StoredFile = { version: 1, links };
    try {
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, file);
    } catch {
      throw this.storageError();
    }
    this.links = links;
  }

  private update(environmentId: string, patch: (link: StoredLink) => StoredLink): void {
    let links: StoredLink[];
    try {
      links = this.load();
    } catch {
      return;
    }
    const index = links.findIndex((link) => link.environmentId === environmentId);
    if (index < 0) return;
    const next = links.slice();
    next[index] = patch(links[index]!);
    try {
      this.save(next);
    } catch {
      // Best effort: a lost status update only shows stale health until the next one.
    }
  }

  private find(environmentId: string): StoredLink | undefined {
    return this.load().find((link) => link.environmentId === environmentId);
  }

  private isExpired(link: PeerLinkWire): boolean {
    return Date.parse(link.expiresAt) <= this.now();
  }

  // ---- talking to a peer ---------------------------------------------------------------------

  /**
   * Fetches `origin + path`. Only the origin `peerOrigin` checked may receive a pairing code or
   * token: a redirect could forward them anywhere, so redirects are never followed.
   */
  private request(origin: string, path: string, init: RequestInit & { timeoutMs?: number }): Promise<Response> {
    const { timeoutMs, ...rest } = init;
    return this.fetchImpl(`${origin}${path}`, {
      ...rest,
      redirect: "manual",
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  }

  /** The environment answering at `origin`, or why nothing there answers as T3 Code / OpenSeek. */
  async probe(origin: string, timeoutMs = this.probeTimeoutMs(origin)): Promise<PeerDescriptor> {
    const deadline = this.now() + timeoutMs;
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const remaining = Math.max(1, deadline - this.now());
        const response = await this.request(origin, "/.well-known/t3/environment", {
          headers: { accept: "application/json" },
          timeoutMs: remaining,
        });
        // No body in the message: it could be anything.
        if (response.status !== 200) throw linkError("not_a_t3_environment", `${origin} answered, but not as a T3 Code environment this version understands.`);
        const descriptor = decodeDescriptor(await response.json().catch(() => undefined));
        if (descriptor === undefined) {
          throw linkError("not_a_t3_environment", `${origin} answered, but not as a T3 Code environment this version understands.`);
        }
        return descriptor;
      } catch (cause) {
        if (cause instanceof PeerLinkError) throw cause;
        const code = errorCode(cause);
        if (code !== undefined && CERT_CODE.test(code)) {
          throw linkError("unreachable", `${origin} presented a certificate this machine rejected (${code}).`);
        }
        // A brief network drop must not list a live peer as down; the deadline still bounds both tries.
        if (attempt === 1 && !isTimeout(cause) && deadline - this.now() > 1_000) {
          await sleep(1_000);
          continue;
        }
        if (isTimeout(cause) || this.now() >= deadline) {
          throw linkError("unreachable", `${origin} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
        }
        throw linkError("unreachable", code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`);
      }
    }
  }

  /** The descriptor at `url` when it answers as `environmentId`; rejects otherwise. */
  private async answersAs(url: string, environmentId: string, timeoutMs?: number): Promise<PeerDescriptor> {
    const descriptor = await this.probe(url, timeoutMs);
    if (descriptor.environmentId !== environmentId) throw new Error("answered as another environment");
    return descriptor;
  }

  private async postJson(origin: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await this.request(origin, path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      timeoutMs: this.probeTimeoutMs(origin),
    });
    return { status: response.status, body: await readObject(response) };
  }

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  private async signIn(origin: string, input: PeerLinkCreateInputWire, clientName: string) {
    try {
      const registered = await this.postJson(origin, "/oauth/mcp/register", {
        client_name: clientName,
        redirect_uris: [LINK_REDIRECT_URI],
        software_id: MCP_PEER_LINK_SOFTWARE_ID,
      });
      const clientId = registered.body.client_id;
      if (registered.status !== 201 && registered.status !== 200) {
        const description = stringField(registered.body, "error_description") ?? stringField(registered.body, "message");
        if (registered.status === 400 && description !== undefined) {
          throw linkError("pairing_rejected", `The peer refused to register this environment: ${description}`);
        }
        throw incompatible(origin);
      }
      if (typeof clientId !== "string") throw incompatible(origin);

      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const state = randomBytes(16).toString("base64url");
      const resource = `${origin}/mcp`;
      const decided = await this.postJson(origin, "/oauth/mcp/decision", {
        authorization: {
          response_type: "code",
          client_id: clientId,
          redirect_uri: LINK_REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          resource,
        },
        decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
      });
      if (decided.status !== 200) {
        const message = stringField(decided.body, "message");
        if (decided.body._tag === "AuthMcpApprovalError" && message !== undefined) throw linkError("pairing_rejected", message);
        throw incompatible(origin);
      }
      const redirectTo = stringField(decided.body, "redirectTo");
      let redirect: URL;
      try {
        redirect = new URL(redirectTo ?? "");
      } catch {
        throw linkError("incompatible", `${origin} answered the sign-in with an address this version cannot read. Update both environments.`);
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        throw linkError(
          "pairing_rejected",
          redirect.searchParams.get("error_description") ?? "The peer did not approve the link. Check the pairing code and try again.",
        );
      }
      const tokenResponse = await this.request(origin, "/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: LINK_REDIRECT_URI,
          client_id: clientId,
          code_verifier: verifier,
          resource,
        }),
        timeoutMs: this.probeTimeoutMs(origin),
      });
      const issued = await readObject(tokenResponse);
      if (tokenResponse.status !== 200) {
        const description = stringField(issued, "error_description");
        if (tokenResponse.status === 400 && description !== undefined) {
          throw linkError("pairing_rejected", `The peer refused the sign-in: ${description}`);
        }
        throw incompatible(origin);
      }
      const accessToken = issued.access_token;
      const expiresIn = issued.expires_in;
      if (typeof accessToken !== "string" || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) {
        throw incompatible(origin);
      }
      return { accessToken, expiresIn };
    } catch (cause) {
      if (cause instanceof PeerLinkError) throw cause;
      // Never the cause: a failed request's error can carry the pairing code or token.
      throw linkError("unreachable", `${origin} stopped answering while linking.`);
    }
  }

  /**
   * The addresses that answer as `environmentId`, in the order given, with what the first one
   * answered. Addresses this environment would not send credentials to are skipped; when none
   * answers as it, the failure says why for each.
   */
  private async answeringAs(urls: readonly string[], environmentId: string, name: string) {
    const checked = await Promise.allSettled(
      urls.map(async (url) => {
        const origin = peerOrigin(url);
        // Loopback is this machine, where anything may answer as the one picked.
        if (this.isOwnLoopback(new URL(origin).hostname)) {
          throw linkError("unreachable", `${origin} is this machine, not ${name}.`);
        }
        const descriptor = await this.probe(origin);
        if (descriptor.environmentId !== environmentId) {
          throw linkError("unreachable", `${origin} answered as another environment, ${descriptor.label}.`, descriptor.label);
        }
        return { origin, descriptor };
      }),
    );
    const matching = checked.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        result.status === "rejected" ? [result.reason instanceof PeerLinkError ? result.reason : linkError("unreachable", "did not answer.")] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      throw linkError(
        "unreachable",
        `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        answeredAs,
      );
    }
    return { primary: first.origin, peer: first.descriptor, origins: [...new Set(matching.map((found) => found.origin))] };
  }

  /** The peer at `urls[0]`, with every address checked for credentials first. */
  private async answeringAt(urls: readonly string[]) {
    const origins = urls.map(peerOrigin);
    const primary = origins[0]!;
    return { primary, peer: await this.probe(primary), origins: [...new Set(origins)] };
  }

  // ---- the service ---------------------------------------------------------------------------

  /** Links `input.url`'s environment; linking again replaces the old link and its token. */
  async link(input: PeerLinkCreateInputWire): Promise<PeerLinkWire> {
    return (await this.linkWith(input, false)).link;
  }

  /** Links like `link`, except that a machine whose link has not expired is left as it is. */
  linkUnlessLinked(input: PeerLinkCreateInputWire): Promise<{ link: PeerLinkWire; alreadyLinked: boolean }> {
    return this.linkWith(input, true);
  }

  private async linkWith(input: PeerLinkCreateInputWire, keepLinked: boolean) {
    if (!this.enabled()) throw linkError("disabled", LINKED_ENVIRONMENTS_OFF);
    const urls = [input.url, ...(input.alternateUrls ?? [])];
    // The user picked a machine: link through the addresses that answer as it, so one that
    // now answers as another never receives the pairing code.
    const { primary, peer, origins } =
      input.expectedEnvironmentId === undefined
        ? await this.answeringAt(urls)
        : await this.answeringAs(urls, input.expectedEnvironmentId, input.expectedLabel ?? input.expectedEnvironmentId);
    const stored = this.find(peer.environmentId);
    const current = stored !== undefined && !this.isExpired(stored) ? stored : undefined;
    if (keepLinked && current !== undefined) return { link: publicLink(current), alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its link only where
    // the link already reaches it, and never moves it.
    if (input.expectedEnvironmentId === undefined && current !== undefined && !current.urls.includes(primary)) {
      throw linkError(
        "pairing_rejected",
        `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      );
    }
    const self = this.options.self();
    if (peer.environmentId === self.environmentId) throw linkError("self", "That address is this environment.");
    if (!linkLimitsHold(peer)) {
      throw linkError(
        "incompatible",
        `${peer.label} runs a version that cannot keep a linked agent's limits. Update it, then link again.`,
      );
    }
    const issued = await this.signIn(primary, input, `${LINK_CLIENT_NAME_PREFIX}${self.label}`);
    const at = this.now();
    const now = new Date(at).toISOString();
    const linked: StoredLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: new Date(at + issued.expiresIn * 1000).toISOString(),
      lastReachedAt: now,
      lastError: null,
      token: issued.accessToken,
    };
    const others = this.load().filter((link) => link.environmentId !== peer.environmentId);
    this.save([...others, linked].sort(byLabel));
    return { link: publicLink(linked), alreadyLinked: false };
  }

  /** Every link, with whether it answers now (a listing waits at most a few seconds per link). */
  async list(): Promise<PeerLinkSummaryWire[]> {
    const links = this.load();
    return Promise.all(links.map((link) => this.statusOf(link)));
  }

  private async statusOf(stored: StoredLink): Promise<PeerLinkSummaryWire> {
    const link = publicLink(stored);
    if (this.isExpired(link)) return { ...link, status: "expired" };
    if (link.urls.length === 0) return { ...link, status: "unreachable" };
    try {
      const answered = await firstFulfilled(link.urls.map((url) => this.answersAs(url, link.environmentId, LIST_PROBE_TIMEOUT_MS)));
      return { ...this.withLabel(link, answered.label), status: "reachable" };
    } catch {
      return { ...link, status: "unreachable" };
    }
  }

  /** A peer's label follows its machine name, so the link takes the one its address answers with. */
  private withLabel(link: PeerLinkWire, label: string): PeerLinkWire {
    if (label === link.label) return link;
    this.update(link.environmentId, (stored) => ({ ...stored, label }));
    return { ...link, label };
  }

  /** The unexpired links' names, from what is stored, without asking any peer. */
  names(): { environmentId: string; label: string }[] {
    return this.load().flatMap((link) => (this.isExpired(link) ? [] : [{ environmentId: link.environmentId, label: link.label }]));
  }

  /** The stored link, without asking the peer whether it answers. */
  get(environmentId: string): PeerLinkWire | undefined {
    const stored = this.find(environmentId);
    return stored === undefined ? undefined : publicLink(stored);
  }

  /** Forgets the link here, then asks the peer to end the link's session (best effort). */
  async unlink(environmentId: string): Promise<{ removed: boolean; endedThere: boolean }> {
    const links = this.load();
    const stored = links.find((link) => link.environmentId === environmentId);
    if (stored === undefined) return { removed: false, endedThere: false };
    this.save(links.filter((link) => link !== stored));
    return { removed: true, endedThere: await this.revokeAtPeer(stored) };
  }

  /** A peer that is gone or too old to revoke lets its session expire instead. */
  private async revokeAtPeer(stored: StoredLink): Promise<boolean> {
    if (stored.urls.length === 0) return false;
    try {
      return await firstFulfilled(
        stored.urls.map(async (url) => {
          // An address can change hands after linking; only the linked peer may see the token.
          await this.answersAs(url, stored.environmentId);
          const response = await this.request(url, "/oauth/mcp/revoke", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: stored.token }),
            timeoutMs: this.probeTimeoutMs(url),
          });
          await response.body?.cancel();
          if (response.status !== 200) throw new Error("not revoked");
          return true;
        }),
      );
    } catch {
      return false;
    }
  }

  /** An address that answers as the linked peer, with its token, ready to call. */
  async resolve(environmentId: string): Promise<ResolvedPeerLink> {
    const stored = this.find(environmentId);
    if (stored === undefined) {
      throw linkError("unknown_link", `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`);
    }
    if (this.isExpired(stored)) {
      throw linkError("expired", `The link to ${stored.label} expired. Link it again with a new pairing code from ${stored.label}.`);
    }
    // The token goes only to an address that still answers as this peer. The addresses race,
    // so a silent one never delays one that answers.
    let answered: { url: string; peer: PeerDescriptor };
    try {
      answered = await firstFulfilled(
        stored.urls.map(async (url) => ({ url, peer: await this.answersAs(url, environmentId) })),
      );
    } catch {
      throw linkError("unreachable", `${stored.label} did not answer at ${stored.urls.join(", ")}.`);
    }
    // A peer moved back to a version that does not fence linked work would carry work past its limits.
    if (!linkLimitsHold(answered.peer)) {
      throw linkError(
        "incompatible",
        `${stored.label} runs a version that cannot keep a linked agent's limits. Update it, then link again.`,
      );
    }
    return {
      link: this.withLabel(publicLink(stored), answered.peer.label),
      url: answered.url,
      token: stored.token,
      capabilities: answered.peer.capabilities,
    };
  }

  /** Records the outcome of a call, so listing shows whether the peer answered last time. */
  recordOutcome(environmentId: string, outcome: { readonly error: string | null }): void {
    this.update(environmentId, (link) =>
      outcome.error === null
        ? { ...link, lastReachedAt: new Date(this.now()).toISOString(), lastError: null }
        : { ...link, lastError: outcome.error },
    );
  }

  /** Records a later end the peer gives the link's session (`T3-Link-Expires-At`): use renews it there. */
  recordExpiry(environmentId: string, expiresAt: string): void {
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at)) return;
    this.update(environmentId, (link) =>
      Date.parse(link.expiresAt) < at ? { ...link, expiresAt: new Date(at).toISOString() } : link,
    );
  }
}

const byLabel = (a: PeerLinkWire, b: PeerLinkWire) =>
  a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);

const incompatible = (origin: string) =>
  linkError("incompatible", `${origin} answered in a shape this version does not understand. Update both environments.`);

const stringField = (body: Record<string, unknown>, key: string) => (typeof body[key] === "string" ? (body[key] as string) : undefined);

async function readObject(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createPeerLinks(options: PeerLinksOptions): PeerLinks {
  return new PeerLinks(options);
}
