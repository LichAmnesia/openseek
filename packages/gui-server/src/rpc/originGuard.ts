// Loopback request guard for the environment server.
//
// The server binds 127.0.0.1 and has no login, so two browser attacks matter:
//   - DNS rebinding: a page on evil.example resolves its own name to 127.0.0.1 and talks to
//     us same-origin. Its requests still carry `Host: evil.example`, so only loopback Host
//     names are accepted.
//   - Cross-site websockets and form posts: WebSockets ignore CORS, so any page could open
//     ws://127.0.0.1:<port>/ws and drive agent turns. Requests that carry an Origin must come
//     from this server's own origin or from an allowed one (the Tauri webview).
// Requests without an Origin (the CLI, curl, tests) are not browser-initiated and pass.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Origins the Tauri webview uses on macOS/Linux (tauri://) and Windows (http(s)://tauri.localhost). */
export const TAURI_ORIGINS: readonly string[] = [
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
];

function hostName(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end === -1 ? hostHeader : hostHeader.slice(0, end + 1);
  }
  const colon = hostHeader.lastIndexOf(":");
  return (colon === -1 ? hostHeader : hostHeader.slice(0, colon)).toLowerCase();
}

export interface OriginGuard {
  /** A 403 response when the request must be refused, otherwise null. */
  check(request: Request): Response | null;
  /** The CORS headers to add for an allowed cross-origin caller (the Tauri webview). */
  corsHeaders(request: Request): Record<string, string>;
}

/**
 * @param networkHosts Host names this server answers to besides loopback ones: its network
 *   addresses while network access is on, so rebinding attacks still fail on every other name.
 */
export function originGuard(
  allowedOrigins: readonly string[] = TAURI_ORIGINS,
  networkHosts: () => ReadonlySet<string> = () => new Set(),
): OriginGuard {
  const allowed = new Set(allowedOrigins.map((o) => o.replace(/\/+$/, "").toLowerCase()));
  const isAllowedCrossOrigin = (origin: string | null): origin is string =>
    origin !== null && allowed.has(origin.toLowerCase());
  return {
    check(request) {
      const host = request.headers.get("host");
      if (host === null || !(LOOPBACK_HOSTS.has(hostName(host)) || networkHosts().has(hostName(host)))) {
        return new Response("forbidden host", { status: 403 });
      }
      const origin = request.headers.get("origin");
      if (origin === null) return null;
      if (origin.toLowerCase() === `http://${host.toLowerCase()}`) return null;
      if (isAllowedCrossOrigin(origin)) return null;
      return new Response("forbidden origin", { status: 403 });
    },
    corsHeaders(request): Record<string, string> {
      const origin = request.headers.get("origin");
      if (!isAllowedCrossOrigin(origin)) return {};
      return {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        // Echo what the preflight asks for: the client adds tracing headers (traceparent, b3).
        "access-control-allow-headers":
          request.headers.get("access-control-request-headers") ??
          "content-type, authorization, x-requested-with",
        vary: "origin",
      };
    },
  };
}
