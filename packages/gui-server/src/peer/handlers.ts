// The peerLinks.* RPCs (upstream ws.ts handlers over PeerLinks, PeerClientPairing and
// PeerLinkRequests @962ed9cb), as plain handlers over JSON wire values.
//
// Served: list, names, link, unlink, pairClient, pairLink, answerRequest (with a link-request
// store; without one, every answer fails `not_found`). Not yet served, failing typed with
// PeerLinkThreadReadError: subscribeThread, threadHistoryPage, threadItem (they need the thread
// relay over the peer's /api/links/thread routes).
import {
  AuthStandardClientScopes,
  type AuthMcpClientAccess,
  PeerLinkError,
  PeerLinkRequestError,
  PeerLinkThreadReadError,
} from "@openseek-gui/contracts";

import type { PlainHandlers } from "../rpc/server.ts";
import { LINKED_ENVIRONMENTS_OFF, type PeerLinks, type PeerLinkWire } from "./peerLinks.ts";
import type { PeerMcpClient } from "./peerMcpClient.ts";

/** The upstream route a linked environment mints a client's pairing at, over the link's session. */
export const PEER_LINK_CLIENT_PAIRING_PATH = "/api/peer-link/client-pairing";

/** The outcome an answered link request records on its card (upstream LinkRequestOutcome). */
export type LinkRequestOutcome =
  | { readonly linkStatus: "declined" }
  | {
      readonly linkStatus: "linked";
      readonly linkedEnvironmentId: string;
      readonly linkedLabel: string;
      readonly linkedAccess: AuthMcpClientAccess;
    }
  | { readonly linkStatus: "failed"; readonly failure: string };

/** Where a thread's link-request cards live; absent until threads can ask to link. */
export interface LinkRequestStore {
  /** The card, or undefined when the thread has none with that id. */
  readonly read: (
    threadId: string,
    turnItemId: string,
  ) => Promise<{ readonly linkStatus: string; readonly url?: string; readonly environmentId?: string } | undefined>;
  /** Records the answer on the card and lets the asking agent hear it. */
  readonly record: (threadId: string, turnItemId: string, outcome: LinkRequestOutcome) => Promise<void>;
}

export interface PeerLinkHandlerDeps {
  readonly links: PeerLinks;
  /** Forgets the client's cached MCP sessions on unlink. */
  readonly mcp?: PeerMcpClient;
  /**
   * The client that asked, for pairClient / pairLink: its scopes here (a pairing never carries
   * more) and the name the linked environment shows. Plain handlers do not see the session, so
   * this defaults to the standard client scopes and "OpenSeek client".
   */
  readonly client?: () => { readonly scopes: readonly string[]; readonly label: string };
  readonly linkRequests?: LinkRequestStore;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

type PairingResult =
  | {
      type: "credential";
      environmentId: string;
      label: string;
      urls: readonly string[];
      credential: string;
      expiresAt: string;
    }
  | {
      type: "unsupported";
      environmentId: string;
      label: string;
      urls: readonly string[];
      reason: "link_access" | "version" | "refused" | "unreachable";
    };

const PAIRING_TIMEOUT_MS = 10_000;

/** Asks the linked environment for a pairing; `request` says for whom (upstream PeerClientPairing.ask). */
async function askPairing(
  deps: PeerLinkHandlerDeps,
  environmentId: string,
  request: { scopes: readonly string[]; clientLabel: string; link?: { access: AuthMcpClientAccess } },
): Promise<PairingResult> {
  const { links } = deps;
  const now = deps.now ?? Date.now;
  if (!links.enabled()) throw new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF });
  const stored = links.get(environmentId);
  if (stored === undefined) {
    throw new PeerLinkError({ reason: "unknown_link", message: "This environment is no longer linked to that one." });
  }
  const { label, urls, access, expiresAt } = stored;
  if (Date.parse(expiresAt) <= now()) {
    throw new PeerLinkError({
      reason: "expired",
      message: `The link to ${label} expired. Link it again with a new pairing code from ${label}.`,
    });
  }
  const unsupported = (reason: Extract<PairingResult, { type: "unsupported" }>["reason"], name = label): PairingResult => ({
    type: "unsupported",
    environmentId,
    label: name,
    urls,
    reason,
  });
  // The linked environment refuses this too; asking would only spend a round trip.
  if (access !== "full-access") return unsupported("link_access");
  let peer: Awaited<ReturnType<PeerLinks["resolve"]>>;
  try {
    peer = await links.resolve(environmentId);
  } catch {
    return unsupported("unreachable");
  }
  if (
    peer.capabilities.linkClientPairing !== true ||
    // One from before this would read the request as a client's and pair the client instead.
    (request.link !== undefined && peer.capabilities.linkPairingForLink !== true)
  ) {
    return unsupported("version", peer.link.label);
  }
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${peer.url}${PEER_LINK_CLIENT_PAIRING_PATH}`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${peer.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(PAIRING_TIMEOUT_MS),
    });
  } catch {
    return unsupported("unreachable", peer.link.label);
  }
  // No cause is logged or returned: a response this version cannot read may hold the credential.
  if (response.status !== 200) {
    await response.body?.cancel();
    return unsupported("refused", peer.link.label);
  }
  let issued: { credential?: unknown; expiresAt?: unknown };
  try {
    issued = (await response.json()) as typeof issued;
  } catch {
    return unsupported("refused", peer.link.label);
  }
  if (typeof issued.credential !== "string" || issued.credential.trim() === "" || typeof issued.expiresAt !== "string") {
    return unsupported("refused", peer.link.label);
  }
  return {
    type: "credential",
    environmentId,
    label: peer.link.label,
    urls,
    credential: issued.credential,
    expiresAt: issued.expiresAt,
  };
}

const threadRelayUnavailable = (deps: PeerLinkHandlerDeps, environmentId: string) => {
  const link = deps.links.get(environmentId);
  if (!deps.links.enabled()) {
    return new PeerLinkThreadReadError({ reason: "disabled", label: link?.label ?? null, message: LINKED_ENVIRONMENTS_OFF });
  }
  if (link === undefined) {
    return new PeerLinkThreadReadError({
      reason: "unknown_link",
      label: null,
      message: "This environment is not linked to that one.",
    });
  }
  return new PeerLinkThreadReadError({
    reason: "incompatible",
    label: link.label,
    message: `Reading ${link.label}'s threads from here is not available in OpenSeek yet. Open ${link.label} directly.`,
  });
};

type AnswerInput = {
  threadId: string;
  turnItemId: string;
  answer:
    | {
        type: "link";
        environmentId?: string;
        label?: string;
        urls: readonly [string, ...string[]];
        access: AuthMcpClientAccess;
        pairingCode: string;
      }
    | { type: "use-existing"; environmentId: string }
    | { type: "decline" };
};

const linkedOutcome = (link: PeerLinkWire): LinkRequestOutcome => ({
  linkStatus: "linked",
  linkedEnvironmentId: link.environmentId,
  linkedLabel: link.label,
  linkedAccess: link.access,
});

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Links the machine the user picked, or finds the link they chose to keep. */
async function answerOutcome(deps: PeerLinkHandlerDeps, answer: AnswerInput["answer"]): Promise<LinkRequestOutcome> {
  const now = deps.now ?? Date.now;
  switch (answer.type) {
    case "decline":
      return { linkStatus: "declined" };
    case "use-existing": {
      const link = deps.links.get(answer.environmentId);
      return link !== undefined && Date.parse(link.expiresAt) > now()
        ? linkedOutcome(link)
        : { linkStatus: "failed", failure: "That environment is no longer linked here, or its link expired. Link it again." };
    }
    case "link": {
      const [url, ...alternateUrls] = answer.urls;
      try {
        const link = await deps.links.link({
          url,
          ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
          pairingCode: answer.pairingCode,
          access: answer.access,
          ...(answer.environmentId === undefined ? {} : { expectedEnvironmentId: answer.environmentId }),
          ...(answer.label === undefined ? {} : { expectedLabel: answer.label }),
        });
        return linkedOutcome(link);
      } catch (cause) {
        return { linkStatus: "failed", failure: errorMessage(cause) };
      }
    }
  }
}

export function peerLinkHandlers(deps: PeerLinkHandlerDeps): PlainHandlers {
  const { links } = deps;
  const client = deps.client ?? (() => ({ scopes: AuthStandardClientScopes, label: "OpenSeek client" }));
  const answering = new Set<string>();

  return {
    "peerLinks.list": async () => ({ links: await links.list() }),
    "peerLinks.names": async () => ({ links: links.names() }),
    "peerLinks.link": (input: Parameters<PeerLinks["link"]>[0]) => links.link(input),
    "peerLinks.unlink": async ({ environmentId }: { environmentId: string }) => {
      const result = await links.unlink(environmentId);
      deps.mcp?.forget(environmentId);
      return result;
    },
    "peerLinks.pairClient": ({ environmentId }: { environmentId: string }) => {
      const { scopes, label } = client();
      return askPairing(deps, environmentId, { scopes, clientLabel: label });
    },
    "peerLinks.pairLink": ({ environmentId, access }: { environmentId: string; access: AuthMcpClientAccess }) =>
      askPairing(deps, environmentId, { scopes: [], clientLabel: client().label, link: { access } }),
    "peerLinks.answerRequest": async (input: AnswerInput) => {
      const store = deps.linkRequests;
      if (store === undefined) throw new PeerLinkRequestError({ reason: "not_found" });
      // One answer per card at a time: two answers racing on one card must not both link.
      if (answering.has(input.turnItemId)) throw new PeerLinkRequestError({ reason: "already_answered" });
      answering.add(input.turnItemId);
      try {
        let card: Awaited<ReturnType<LinkRequestStore["read"]>>;
        try {
          card = await store.read(input.threadId, input.turnItemId);
        } catch (cause) {
          throw new PeerLinkRequestError({ reason: "load_failed", cause });
        }
        if (card === undefined) throw new PeerLinkRequestError({ reason: "not_found" });
        if (card.linkStatus !== "pending") throw new PeerLinkRequestError({ reason: "already_answered" });
        // An id beside an address is what answered there, recorded by an older server. Linking
        // that machine could send its pairing code to the address.
        const outcome: LinkRequestOutcome =
          card.url !== undefined && card.environmentId !== undefined && input.answer.type === "link" && input.answer.environmentId !== undefined
            ? { linkStatus: "failed", failure: "This request is from before an update. Ask for the link again." }
            : await answerOutcome(deps, input.answer);
        try {
          await store.record(input.threadId, input.turnItemId, outcome);
        } catch (cause) {
          throw new PeerLinkRequestError({ reason: "record_failed", cause });
        }
      } finally {
        answering.delete(input.turnItemId);
      }
    },
    // Needs the thread relay (the peer's /api/links/thread routes); typed failure until then.
    "peerLinks.subscribeThread": ({ environmentId }: { environmentId: string }) => ({
      // biome-ignore lint/correctness/useYield: fails before its first item.
      async *[Symbol.asyncIterator]() {
        throw threadRelayUnavailable(deps, environmentId);
      },
    }),
    "peerLinks.threadHistoryPage": async ({ environmentId }: { environmentId: string }) => {
      throw threadRelayUnavailable(deps, environmentId);
    },
    "peerLinks.threadItem": async ({ environmentId }: { environmentId: string }) => {
      throw threadRelayUnavailable(deps, environmentId);
    },
  } as unknown as PlainHandlers;
}
