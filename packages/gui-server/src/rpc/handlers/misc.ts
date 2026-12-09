// Small server.* answers and empty-but-live lists the client subscribes to on every screen:
// provider refresh, runtime-mode limits, source-control discovery, client activity,
// scheduled tasks and local-server discovery. Each list holds its first snapshot open
// until the feature behind it lands.
import { ThreadHandoffError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";
import { git } from "./vcs.ts";

const none = { _tag: "None" };
const some = (value: string) => ({ _tag: "Some", value });

async function gitDiscovery() {
  const version = await git(process.cwd(), ["--version"]).catch(() => null);
  const ok = version !== null && version.code === 0;
  return {
    kind: "git",
    implemented: true,
    label: "Git",
    executable: "git",
    status: ok ? "available" : "missing",
    version: ok ? some(version.stdout.trim().replace(/^git version\s*/, "")) : none,
    installHint: "Install Git from https://git-scm.com",
    detail: none,
  };
}

export function miscHandlers(
  providers: () => ReadonlyArray<unknown>,
  sourceControlProviders: () => Promise<ReadonlyArray<unknown>> = async () => [],
): PlainHandlers {
  return {
    "server.refreshProviders": async () => ({ providers: providers() }),
    // One local owner and no pairing yet: nothing to list, held open for later changes.
    subscribeAuthAccess: (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        push({
          version: 1,
          revision: 1,
          type: "snapshot",
          payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
        });
        return () => {};
      }),
    "server.getProviderRuntimeModeLimits": async () => ({ limits: [] }),
    "server.discoverSourceControl": async () => ({
      versionControlSystems: [await gitDiscovery()],
      sourceControlProviders: await sourceControlProviders(),
    }),
    "server.reportClientActivity": async () => undefined,
    // Nothing to import or gateway yet: openseek keeps its MCP servers in its own config.
    "tools.agentMcpServers": async () => ({ servers: [] }),
    "mcpGateway.servers": async () => ({ enabled: false, servers: [] }),
    "issueTrackers.list": async () => ({ trackers: [], accounts: [], bindings: {}, accountBindings: {} }),
    // No paired environments, so a thread has nowhere to move and no links to list.
    "peerLinks.list": async () => ({ links: [] }),
    "peerLinks.names": async () => ({ links: [] }),
    "threadHandoff.options": async () => ({ options: [] }),
    "threadHandoff.start": async () => {
      throw new ThreadHandoffError({ reason: "refused", message: "No other environment is paired with this one." });
    },
    "threadHandoff.cancel": async () => {
      throw new ThreadHandoffError({ reason: "not_found", message: "No move is waiting on this thread." });
    },
    "threadHandoff.adopt": async () => {
      throw new ThreadHandoffError({ reason: "not_found", message: "This thread was not moved here." });
    },
    // Usage covers the coding agents' own session logs; openseek runs report none yet.
    "server.getUsageSummary": async (payload) => {
      const input = payload as { sinceDay: string; untilDay: string; timeZone: string };
      return {
        contractVersion: 6,
        readAt: new Date().toISOString(),
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        buckets: [],
        sources: [],
        pricing: { status: "unavailable", source: "openseek", fetchedAt: null, knownModels: 0 },
        scanDurationMs: 0,
      };
    },
  } as PlainHandlers;
}
