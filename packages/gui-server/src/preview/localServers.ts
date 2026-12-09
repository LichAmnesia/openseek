// Dev servers listening on this computer (upstream apps/server/src/preview/PortScanner.ts
// @962ed9cb, much reduced): the browser panel offers them as places to open. Found with lsof;
// platforms without it list none.
import { execFile } from "node:child_process";

import { PreviewStopLocalServerError } from "@openseek-gui/contracts";
import { isLoopbackHost } from "@openseek-gui/shared/preview";

export interface LocalServer {
  host: string;
  port: number;
  url: string;
  processName: string | null;
  pid: number | null;
  terminal: null;
}

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) => {
    execFile(file, args, { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }, (_error, stdout) => resolve(String(stdout ?? "")));
  });

/** Parses `lsof -F pcn` output into listening sockets. */
export function parseLsof(output: string): Array<{ pid: number; command: string; host: string; port: number }> {
  const sockets: Array<{ pid: number; command: string; host: string; port: number }> = [];
  let pid = 0;
  let command = "";
  for (const line of output.split("\n")) {
    const field = line[0];
    const value = line.slice(1);
    if (field === "p") pid = Number.parseInt(value, 10);
    else if (field === "c") command = value;
    else if (field === "n") {
      const match = /^(.*):(\d+)$/.exec(value);
      if (!match) continue;
      sockets.push({ pid, command, host: match[1]!.replace(/^\[|\]$/g, ""), port: Number.parseInt(match[2]!, 10) });
    }
  }
  return sockets;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PROBE_TTL_MS = 15_000;
const probes = new Map<string, { web: boolean; until: number }>();

/** Whether a port serves a page, as upstream judges it: HTML, or a redirect somewhere. */
async function servesPage(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1_000) });
    void response.body?.cancel();
    if (REDIRECTS.has(response.status) && response.headers.get("location")) return true;
    if (response.status < 200 || response.status >= 300 || response.status === 204 || response.status === 205) return false;
    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    return type === "text/html" || type === "application/xhtml+xml";
  } catch {
    return false;
  }
}

async function isWeb(server: LocalServer): Promise<boolean> {
  const key = `${server.pid}:${server.port}`;
  const cached = probes.get(key);
  if (cached && cached.until > Date.now()) return cached.web;
  const web = await servesPage(`http://127.0.0.1:${server.port}/`);
  probes.set(key, { web, until: Date.now() + PROBE_TTL_MS });
  return web;
}

/** Web servers on loopback or all interfaces, one per port, ignoring OpenSeek's own processes. */
export async function scanLocalServers(ownPids: ReadonlySet<number>): Promise<LocalServer[]> {
  const listening = await listeningServers(ownPids);
  const devtools = await devtoolsPids(listening.flatMap((server) => (server.pid ? [server.pid] : [])));
  const web = await Promise.all(listening.map((server) => (server.pid !== null && devtools.has(server.pid) ? false : isWeb(server))));
  return listening.filter((_, index) => web[index]);
}

/** A browser some tool drives listens only for DevTools, which is no page to preview. */
async function devtoolsPids(pids: ReadonlyArray<number>): Promise<Set<number>> {
  if (pids.length === 0) return new Set();
  const output = await run("ps", ["-o", "pid=,args=", "-p", [...new Set(pids)].join(",")]);
  const found = new Set<number>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match && /(?:^|\s)--remote-debugging-port=/.test(match[2]!)) found.add(Number(match[1]));
  }
  return found;
}

async function listeningServers(ownPids: ReadonlySet<number>): Promise<LocalServer[]> {
  if (process.platform === "win32") return [];
  const sockets = parseLsof(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]));
  const byPort = new Map<number, LocalServer>();
  for (const socket of sockets) {
    if (ownPids.has(socket.pid) || socket.port < 1024 || byPort.has(socket.port)) continue;
    const anyHost = socket.host === "*" || socket.host === "0.0.0.0" || socket.host === "::";
    if (!anyHost && !isLoopbackHost(socket.host)) continue;
    byPort.set(socket.port, {
      host: anyHost ? "localhost" : socket.host,
      port: socket.port,
      // A server bound to one loopback address answers only there; localhost may resolve elsewhere.
      url: anyHost ? `http://localhost:${socket.port}` : `http://${socket.host.includes(":") ? `[${socket.host}]` : socket.host}:${socket.port}`,
      processName: socket.command || null,
      pid: socket.pid > 0 ? socket.pid : null,
      terminal: null,
    });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Stops the process listening on `port`; it must be that pid, and not in OpenSeek's own group. */
export async function stopLocalServer(input: { pid: number; port: number }, ownPids: ReadonlySet<number>): Promise<void> {
  if (process.platform === "win32") throw new PreviewStopLocalServerError({ reason: "unsupported" });
  const listening = (await listeningServers(new Set())).find((server) => server.port === input.port);
  if (!listening || listening.pid !== input.pid) throw new PreviewStopLocalServerError({ reason: "not-found" });
  const group = Number.parseInt((await run("ps", ["-o", "pgid=", "-p", String(input.pid)])).trim(), 10);
  const ownGroup = Number.parseInt((await run("ps", ["-o", "pgid=", "-p", String(process.pid)])).trim(), 10);
  if (ownPids.has(input.pid) || (Number.isFinite(group) && group === ownGroup)) {
    throw new PreviewStopLocalServerError({ reason: "shared-group" });
  }
  try {
    process.kill(input.pid, "SIGTERM");
  } catch (cause) {
    throw new PreviewStopLocalServerError({ reason: "signal-failed", cause });
  }
}
