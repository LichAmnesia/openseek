// /api/device-hub/*: the panel's way to the token-protected loopback device hub, as upstream's
// DeviceHubProxy: an allowlist of stream, screenshot and tuning paths, the caller's cookies and
// credentials never forwarded, the hub's token added, and responses that cannot render as pages.
import type { ServerWebSocket } from "bun";

import type { ExtraSocket } from "../rpc/app.ts";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const ALLOWED_PATHS: readonly RegExp[] = [
  /^\/api\/devices$/,
  /^\/vendor\/serve-sim\/api$/,
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-sim\/api\/event-log(\/events)?$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/(stream\.mjpeg|stream\.avcc|config|health|ax|foreground)$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/panel\/(1|3)\/stream\.avcc$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-sim\/appstate$/,
  /^\/vendor\/serve-emu\/api$/,
  /^\/vendor\/serve-emu\/api\/(devices|screenshot|stream-mode|stream-settings|accessibility|fold)$/,
  /^\/vendor\/serve-emu\/health$/,
];
// Paths that take methods besides GET.
const MUTABLE_PATHS: readonly RegExp[] = [
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/api\/(screenshot|stream-mode|stream-settings)$/,
  /^\/vendor\/serve-emu\/api\/fold$/,
];
const ALLOWED_WS_PATHS: readonly RegExp[] = [/^\/api\/devices\/ws$/, /^\/vendor\/serve-sim\/helper\/ws$/, /^\/vendor\/serve-emu\/ws$/];

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "x-forwarded-proto",
]);
const DROPPED_RESPONSE_HEADERS = new Set(["content-encoding", "transfer-encoding", "connection", "set-cookie", "clear-site-data", "content-length"]);
const SCREENSHOT_PATHS = new Set(["/vendor/serve-sim/api/screenshot", "/vendor/serve-emu/api/screenshot"]);

export interface HubEndpoint {
  readonly origin: string;
  readonly token: string;
}

export interface DeviceHubProxyOptions {
  /** The running hub, or null while device support is off or starting. */
  readonly hub: () => HubEndpoint | null;
  /** Screenshots go through the service, which falls back to simctl where the hub cannot. */
  readonly screenshot?: (deviceId: string) => Promise<Uint8Array>;
}

const matches = (paths: readonly RegExp[], path: string) => paths.some((pattern) => pattern.test(path));

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

/** The hub path and the query to forward (the auth ticket and host id stay here). */
function upstreamTarget(url: URL): { hubPath: string; search: URLSearchParams } {
  const hubPath = url.pathname.slice(DEVICE_HUB_ROUTE_PREFIX.length) || "/";
  const search = new URLSearchParams(url.search);
  search.delete("wsTicket");
  search.delete("hostId");
  return { hubPath, search };
}

const withSearch = (path: string, search: URLSearchParams) => (search.size > 0 ? `${path}?${search.toString()}` : path);

export function forwardHeaders(headers: Headers, hubOrigin: string, token: string): Headers {
  const forwarded = new Headers();
  for (const [name, value] of headers) {
    if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) forwarded.set(name, value);
  }
  // serve-emu refuses mutations whose Origin differs from the request origin.
  if (headers.has("origin")) forwarded.set("origin", hubOrigin);
  forwarded.set("authorization", `Bearer ${token}`);
  return forwarded;
}

export function deviceHubProxy(options: DeviceHubProxyOptions): {
  route: (request: Request, pathname: string) => Promise<Response | null>;
  socket: ExtraSocket;
} {
  async function route(request: Request, pathname: string): Promise<Response | null> {
    if (pathname !== DEVICE_HUB_ROUTE_PREFIX && !pathname.startsWith(`${DEVICE_HUB_ROUTE_PREFIX}/`)) return null;
    const url = new URL(request.url);
    const { hubPath, search } = upstreamTarget(url);
    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (upgrade) {
      if (!matches(ALLOWED_WS_PATHS, hubPath)) return text("Not Found", 404);
      if (!options.hub()) return text("Device hub is not running", 503);
      return null; // the socket route upgrades it
    }
    if (!matches(ALLOWED_PATHS, hubPath) && !matches(MUTABLE_PATHS, hubPath)) return text("Not Found", 404);
    const readOnly = request.method === "GET" || request.method === "HEAD";
    if (!matches(readOnly ? ALLOWED_PATHS : MUTABLE_PATHS, hubPath)) return text("Method Not Allowed", 405);
    const hub = options.hub();
    if (!hub) return text("Device hub is not running", 503);
    const device = search.get("device");
    if (device && SCREENSHOT_PATHS.has(hubPath) && options.screenshot) {
      try {
        const png = await options.screenshot(device);
        return new Response(png, { headers: { "content-type": "image/png", "cache-control": "no-store, no-transform" } });
      } catch {
        return text("Screenshot failed", 502);
      }
    }
    let upstream: Response;
    try {
      upstream = await fetch(`${hub.origin}${withSearch(hubPath, search)}`, {
        method: request.method,
        headers: forwardHeaders(request.headers, hub.origin, hub.token),
        ...(readOnly ? {} : { body: await request.arrayBuffer() }),
        signal: request.signal,
        redirect: "manual",
      });
    } catch {
      return text("Device hub request failed", 502);
    }
    const headers = new Headers();
    for (const [name, value] of upstream.headers) {
      if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
    }
    // Long-lived MJPEG and AVCC responses must not be buffered by compression.
    headers.set("cache-control", "no-store, no-transform");
    // Hub responses are data and streams; none renders as a page on this origin.
    headers.set("x-content-type-options", "nosniff");
    headers.set("content-security-policy", "default-src 'none'; sandbox");
    const body =
      upstream.body && headers.get("content-type")?.startsWith("multipart/x-mixed-replace")
        ? repeatStillFrame(upstream.body)
        : upstream.body;
    return new Response(body, { status: upstream.status, headers });
  }

  type Pipe = { upstream: WebSocket | null; pending: Array<string | Buffer>; closed: boolean };
  const pipes = new WeakMap<object, Pipe>();
  const socket: ExtraSocket = {
    open(ws: ServerWebSocket<never>) {
      const hub = options.hub();
      const pipe: Pipe = { upstream: null, pending: [], closed: false };
      pipes.set(ws, pipe);
      if (!hub) {
        ws.close(1013, "Device hub is not running");
        return;
      }
      const { hubPath, search } = upstreamTarget(new URL((ws.data as { url: string }).url));
      const upstream = new WebSocket(`${hub.origin.replace(/^http/, "ws")}${withSearch(hubPath, search)}`, {
        headers: { authorization: `Bearer ${hub.token}`, origin: hub.origin },
      } as never);
      upstream.binaryType = "arraybuffer";
      pipe.upstream = upstream;
      upstream.addEventListener("open", () => {
        for (const message of pipe.pending.splice(0)) upstream.send(message);
      });
      upstream.addEventListener("message", (event) => {
        const data = event.data;
        ws.send(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
      });
      upstream.addEventListener("close", (event) => {
        if (!pipe.closed) ws.close(event.code === 1005 || event.code === 1006 ? 1011 : event.code, event.reason);
      });
      upstream.addEventListener("error", () => {
        if (!pipe.closed) ws.close(1011, "Device hub socket failed");
      });
    },
    message(ws: ServerWebSocket<never>, message: string | Buffer) {
      const pipe = pipes.get(ws);
      if (!pipe?.upstream) return;
      if (pipe.upstream.readyState === WebSocket.OPEN) pipe.upstream.send(message);
      else if (pipe.upstream.readyState === WebSocket.CONNECTING && pipe.pending.length < 256) pipe.pending.push(message);
    },
    close(ws: ServerWebSocket<never>) {
      const pipe = pipes.get(ws);
      if (!pipe) return;
      pipe.closed = true;
      if (pipe.upstream && pipe.upstream.readyState <= WebSocket.OPEN) pipe.upstream.close();
    },
  };
  return { route, socket };
}

const STILL_FRAME_DELAY_MS = 100;
const HEADER_END = Buffer.from("\r\n\r\n");
const MAX_PART_BYTES = 16 * 1024 * 1024;

/**
 * Browsers paint a multipart/x-mixed-replace part only once the next one begins, and the hub
 * writes a part only when the screen changes. Re-sending the last complete part after a short
 * quiet period makes a still screen paint. Unknown framing passes through untouched.
 */
export function repeatStillFrame(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let buffer: Buffer = Buffer.alloc(0);
  let still: Buffer | null = null;
  let tracking = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resent = false;
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (timer) clearTimeout(timer);
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
      if (!tracking) return;
      buffer = Buffer.concat([buffer, value]);
      for (;;) {
        const headerEnd = buffer.indexOf(HEADER_END);
        if (headerEnd < 0) {
          if (buffer.length > 16 * 1024) tracking = false;
          break;
        }
        const headers = buffer.subarray(0, headerEnd).toString("latin1").trimStart();
        const length = Number(/^content-length:\s*(\d+)\s*$/im.exec(headers)?.[1]);
        if (!headers.startsWith("--") || !(length <= MAX_PART_BYTES)) {
          tracking = false;
          break;
        }
        const end = headerEnd + HEADER_END.length + length + 2;
        if (buffer.length < end) break;
        still = buffer.subarray(0, end);
        buffer = buffer.subarray(end);
        resent = false;
      }
      if (still && buffer.length === 0 && !resent) {
        const part = still;
        timer = setTimeout(() => {
          resent = true;
          try {
            controller.enqueue(new Uint8Array(part));
          } catch {
            // the response already ended
          }
        }, STILL_FRAME_DELAY_MS);
      }
    },
    cancel(reason) {
      if (timer) clearTimeout(timer);
      return reader.cancel(reason);
    },
  });
}
