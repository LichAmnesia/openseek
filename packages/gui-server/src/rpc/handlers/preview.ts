// preview.*: the browser panel's tabs, served by the headless browser on this computer
// (preview/previewManager.ts), and the dev servers it offers to open.
import { pushStream } from "../../orch2/handlers.ts";
import { scanLocalServers, stopLocalServer } from "../../preview/localServers.ts";
import type { PreviewManager } from "../../preview/previewManager.ts";
import type { PlainHandlers } from "../server.ts";

const LOCAL_SERVER_SCAN_MS = 5_000;

export function previewHandlers(manager: PreviewManager): PlainHandlers {
  const ownPids = () => new Set([process.pid, ...manager.browserPids()]);
  return {
    "preview.open": async (input: never) => manager.open(input),
    "preview.resize": async (input: never) => manager.resize(input),
    "preview.adjust": async (input: never) => manager.adjust(input),
    "preview.close": async (input: { threadId: string; tabId?: string }) => {
      manager.close(input);
    },
    "preview.list": async (input: { threadId: string }) => manager.list(input.threadId),
    "preview.clearProfile": async (input: { profileId: string }) => manager.clearProfile(input.profileId),
    // Profiles live in the client's settings; the server keeps one browser context per id.
    "preview.reportProfiles": async () => undefined,
    // Desktop-run tabs report here; every OpenSeek tab runs on the server, which knows its status.
    "preview.reportStatus": async () => undefined,
    "preview.stopLocalServer": async (input: { pid: number; port: number }) => stopLocalServer(input, ownPids()),
    subscribePreviewEvents: (_input: unknown, { signal }: { signal: AbortSignal }) =>
      pushStream(signal, (push) => manager.subscribe(push)),
    subscribeHtmlPreviewTheme: (input: { threadId: string; theme: unknown }, { signal }: { signal: AbortSignal }) =>
      pushStream(signal, (push) => {
        const themes = manager.htmlThemes.get(input.threadId) ?? new Set();
        const entry = { ...(input.theme as object) };
        themes.add(entry);
        manager.htmlThemes.set(input.threadId, themes);
        push(true);
        return () => {
          themes.delete(entry);
          if (themes.size === 0) manager.htmlThemes.delete(input.threadId);
        };
      }),
    subscribeDiscoveredLocalServers: (_input: unknown, { signal }: { signal: AbortSignal }) =>
      pushStream(signal, (push) => {
        let last = "";
        const scan = async () => {
          const servers = await scanLocalServers(ownPids());
          const fingerprint = JSON.stringify(servers);
          if (fingerprint === last) return;
          last = fingerprint;
          push({ servers, scannedAt: new Date().toISOString() });
        };
        void scan();
        const timer = setInterval(() => void scan(), LOCAL_SERVER_SCAN_MS);
        return () => clearInterval(timer);
      }),
  } as PlainHandlers;
}
