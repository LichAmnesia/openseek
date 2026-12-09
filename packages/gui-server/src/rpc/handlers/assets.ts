// assets.createUrl and the /api/assets/<token>/<name> route behind it: the client asks for a
// short-lived URL to a file (a workspace file, a media file a reply points at, a project's
// favicon) and loads it over HTTP. Tokens live in memory; a restart re-mints them, as the
// client already does when a URL expires.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  AssetAttachmentNotFoundError,
  AssetProjectFaviconNotFoundError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspacePathValidationError,
} from "@openseek-gui/contracts";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
} from "@openseek-gui/shared/mcpApp";
import { HTML_RENDER_ESCAPE_SCRIPT, HTML_RENDER_FULLSCREEN_PARAM } from "@openseek-gui/shared/htmlRender";

import type { PlainHandlers } from "../server.ts";

export const ASSET_URL_TTL_MS = 60 * 60_000;

/** Where upstream looks for a project's icon, in its order. */
const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  ".idea/icon.svg",
  "web/favicon.png",
] as const;

interface Grant {
  readonly path: string;
  readonly fileName: string;
  readonly attachment: boolean;
  readonly expiresAt: number;
  /** An MCP app's document: served as HTML with the host bridge, which proves it with this. */
  readonly mcpAppProof?: string;
}

export class AssetRegistry {
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly ttlMs = ASSET_URL_TTL_MS) {}

  mint(
    path: string,
    attachment = false,
    options: { fileName?: string; mcpAppProof?: string } = {},
  ): { relativeUrl: string; expiresAt: number } {
    this.sweep();
    const token = randomBytes(18).toString("base64url");
    const fileName = (options.fileName ?? basename(path)).replace(/[^\w.-]/g, "_") || "file";
    const expiresAt = Date.now() + this.ttlMs;
    this.grants.set(token, {
      path,
      fileName,
      attachment,
      expiresAt,
      ...(options.mcpAppProof ? { mcpAppProof: options.mcpAppProof } : {}),
    });
    return { relativeUrl: `/api/assets/${token}/${fileName}`, expiresAt };
  }

  /** Answers GET /api/assets/<token>/<name>; null when the path is not an asset route. */
  serve(pathname: string, request?: Request): Response | null {
    const match = /^\/api\/assets\/([\w.-]+)\/[^/]+$/.exec(pathname);
    if (!match) return null;
    const grant = this.grants.get(match[1]!);
    if (!grant || grant.expiresAt < Date.now()) return new Response("expired", { status: 404 });
    if (!existsSync(grant.path) || !statSync(grant.path).isFile()) {
      return new Response("not found", { status: 404 });
    }
    const headers: Record<string, string> = {
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
    };
    if (grant.attachment) headers["content-disposition"] = `attachment; filename="${grant.fileName}"`;
    if (grant.mcpAppProof !== undefined && !grant.attachment) return mcpAppDocument(grant, headers, request);
    // A stored page (an html_render or an MCP app's document) opens inline as HTML, sandboxed as
    // upstream serves it; full screen adds the Escape forwarder.
    if (!grant.attachment && /[-.]html?$/i.test(grant.path)) {
      const fullscreen = request ? new URL(request.url).searchParams.has(HTML_RENDER_FULLSCREEN_PARAM) : false;
      const body = fullscreen ? `${readFileSync(grant.path, "utf8")}${HTML_RENDER_ESCAPE_SCRIPT}` : Bun.file(grant.path);
      return new Response(body, {
        headers: {
          ...headers,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        },
      });
    }
    return new Response(Bun.file(grant.path), { headers });
  }

  private sweep(): void {
    const now = Date.now();
    for (const [token, grant] of this.grants) if (grant.expiresAt < now) this.grants.delete(token);
  }
}

/**
 * An MCP app's document with the theme, cookie and host-bridge bootstraps. The proof goes only
 * into a frame's navigation, never into a readable fetch, and nothing caches it.
 */
function mcpAppDocument(grant: Grant, headers: Record<string, string>, request?: Request): Response {
  if (statSync(grant.path).size > MCP_APP_MAX_HTML_BYTES) {
    return new Response("MCP app is too large to preview.", { status: 413 });
  }
  const html = injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(readFileSync(grant.path, "utf8")));
  const frame = request?.headers.get("sec-fetch-dest") === "iframe";
  return new Response(frame ? injectMcpAppDocumentBootstrap(html, grant.mcpAppProof) : injectMcpAppDocumentBootstrap(html), {
    headers: {
      ...headers,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

type Resource = { _tag: string } & Record<string, unknown>;

export interface AssetHandlerOptions {
  readonly registry: AssetRegistry;
  /** The folder a thread works in: its worktree, else its project's root. */
  readonly threadCwd: (threadId: string) => string | undefined;
  readonly homeDir?: string;
  /** The stored file behind a chat attachment id. */
  readonly attachmentPath?: (attachmentId: string) => string | null;
}

/** The path with symlinks resolved; a missing tail is kept under its real parent. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
};

const inside = (root: string, path: string) => {
  const rel = relative(real(root), real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
};

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

export function assetHandlers(options: AssetHandlerOptions): PlainHandlers {
  const home = options.homeDir ?? homedir();
  const expand = (path: string) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

  const issue = (
    resource: Resource,
    path: string,
    attachment: boolean,
    mint: { fileName?: string; mcpAppProof?: string } = {},
  ) => {
    if (!isFile(path)) throw new AssetWorkspaceAssetNotFoundError({ resource, checkedPath: path } as never);
    const stat = statSync(path);
    return {
      ...options.registry.mint(path, attachment, mint),
      ...(mint.mcpAppProof ? { mcpAppDocumentProof: mint.mcpAppProof } : {}),
      sourcePath: path,
      fileRevision: `${Math.trunc(stat.mtimeMs)}-${stat.size}`,
    };
  };

  /** A path inside `root`, relative to it or absolute; anything outside is refused. */
  const workspacePath = (resource: Resource, root: string, path: string) => {
    const target = resolve(root, expand(path));
    if (!inside(root, target)) {
      throw new AssetWorkspacePathValidationError({ resource, cause: `${path} is outside ${root}` } as never);
    }
    return target;
  };

  const threadRoot = (resource: Resource) => {
    const cwd = options.threadCwd(String(resource.threadId));
    if (!cwd) throw new AssetWorkspaceContextNotFoundError({ resource } as never);
    return cwd;
  };

  return {
    "assets.createUrl": async (input: { resource: Resource }) => {
      const resource = input.resource;
      const attachment = resource.disposition === "attachment";
      switch (resource._tag) {
        case "workspace-file": {
          const root = threadRoot(resource);
          return issue(resource, workspacePath(resource, root, String(resource.path)), attachment);
        }
        case "draft-workspace-file": {
          const root = String(resource.cwd);
          return issue(resource, workspacePath(resource, root, String(resource.path)), attachment);
        }
        case "media-file": {
          // A reply may point at media anywhere on this computer; a relative path is the thread's.
          const path = expand(String(resource.path));
          const target = isAbsolute(path) ? path : resolve(threadRoot(resource), path);
          return issue(resource, target, attachment);
        }
        case "project-favicon": {
          const cwd = String(resource.cwd);
          const hinted = typeof resource.path === "string" ? [resource.path] : [];
          for (const candidate of [...hinted, ...FAVICON_CANDIDATES]) {
            const target = resolve(cwd, candidate);
            if (inside(cwd, target) && isFile(target)) return issue(resource, target, false);
          }
          throw new AssetProjectFaviconNotFoundError({ resource } as never);
        }
        case "attachment": {
          const path = options.attachmentPath?.(String(resource.attachmentId)) ?? null;
          if (!path) throw new AssetAttachmentNotFoundError({ resource } as never);
          // An app document opens as one, inline, for the frame that asked with a document id.
          if (
            resource.renderIntent === "mcp-app" &&
            resource.disposition === "inline" &&
            String(resource.attachmentId).endsWith("-html") &&
            typeof resource.mcpAppDocumentId === "string"
          ) {
            return issue(resource, path, false, {
              fileName: typeof resource.fileName === "string" ? resource.fileName : "app.html",
              mcpAppProof: randomBytes(24).toString("base64url"),
            });
          }
          // Downloads unless the viewer asked to show it inline, as upstream does.
          return issue(resource, path, resource.disposition !== "inline");
        }
        default:
          // Tool output images, attachments, app icons, theme backgrounds and host media
          // arrive with the features that produce them.
          throw new AssetWorkspaceAssetNotFoundError({ resource } as never);
      }
    },
  };
}
