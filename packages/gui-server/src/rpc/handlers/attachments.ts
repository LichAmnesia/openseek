// Chat attachments, as upstream moves them: the composer mints an upload slot
// (attachments.createUploadUrl), POSTs the bytes to /api/attachments/upload/<token>, and sends
// the message with the attachment's id. Pasted images can also arrive inline as data URLs
// (assets.persistChatAttachments). Files live in one folder, named by id, and are served back
// through the `attachment` asset resource.
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

import { PersistChatAttachmentsError } from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";

export const ATTACHMENT_UPLOAD_URL_TTL_MS = 10 * 60_000;
export const ATTACHMENT_UPLOAD_PREFIX = "/api/attachments/upload/";
const PENDING = "pending";

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/avif": "avif",
};

/** The id suffix upstream uses: the file's extension, or `bin` when it has none we keep. */
function extensionOf(type: string, name: string, mimeType: string): string {
  if (type !== "file") {
    const known = IMAGE_EXTENSIONS[mimeType.toLowerCase()];
    if (known) return known;
  }
  const ext = extname(name).slice(1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) && ext !== "part" ? ext : "bin";
}

/** A thread id as the leading segment of an attachment id. */
function threadSegment(threadId: string): string {
  const segment = threadId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80);
  return segment === PENDING ? "_pending" : segment || "thread";
}

interface UploadSlot {
  readonly attachmentId: string;
  readonly sizeBytes: number;
  readonly expiresAt: number;
}

export class AttachmentStore {
  private readonly slots = new Map<string, UploadSlot>();

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** The stored file for an id; ids carry no path separators or dots, so none escapes `dir`. */
  pathOf(attachmentId: string): string | null {
    if (!/^[\w-]+$/.test(attachmentId)) return null;
    const path = join(this.dir, attachmentId);
    return existsSync(path) ? path : null;
  }

  mintUpload(input: { type?: string; name: string; mimeType: string; sizeBytes: number }) {
    this.sweep();
    const attachmentId = `${PENDING}-${randomUUID()}-${extensionOf(input.type ?? "image", input.name, input.mimeType)}`;
    const token = randomBytes(18).toString("base64url");
    const expiresAt = Date.now() + ATTACHMENT_UPLOAD_URL_TTL_MS;
    this.slots.set(token, { attachmentId, sizeBytes: input.sizeBytes, expiresAt });
    return { attachmentId, relativeUrl: `${ATTACHMENT_UPLOAD_PREFIX}${token}`, expiresAt };
  }

  /** Answers POST /api/attachments/upload/<token>; null when the path is not an upload. */
  async receive(request: Request, pathname: string): Promise<Response | null> {
    if (!pathname.startsWith(ATTACHMENT_UPLOAD_PREFIX)) return null;
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    const token = pathname.slice(ATTACHMENT_UPLOAD_PREFIX.length);
    const slot = this.slots.get(token);
    if (!slot || slot.expiresAt < Date.now()) return new Response("Not Found", { status: 404 });
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength !== slot.sizeBytes) {
      return new Response(`Body was ${body.byteLength} bytes, expected ${slot.sizeBytes}.`, { status: 400 });
    }
    const path = join(this.dir, slot.attachmentId);
    if (existsSync(path)) return new Response("Attachment already uploaded.", { status: 409 });
    writeFileSync(path, body);
    this.slots.delete(token);
    return new Response(null, { status: 204 });
  }

  /** Writes an inline image (a data URL) for a thread and returns its chat attachment. */
  persistInline(threadId: string, attachment: { name: string; mimeType: string; dataUrl: string; id?: string }) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(attachment.dataUrl);
    if (!match) throw new Error(`Attachment '${attachment.name}' is not a data URL.`);
    const bytes = match[2]
      ? Buffer.from(match[3]!, "base64")
      : Buffer.from(decodeURIComponent(match[3]!), "utf8");
    const mimeType = (match[1] ?? attachment.mimeType).toLowerCase();
    const id = `${threadSegment(threadId)}-${randomUUID()}-${extensionOf("image", attachment.name, mimeType)}`;
    writeFileSync(join(this.dir, id), bytes);
    return { type: "image", id, name: attachment.name, mimeType, sizeBytes: bytes.byteLength };
  }

  /** Stores an MCP app's document for a thread; the `-html` suffix serves it as one. */
  persistHtml(threadId: string, html: string): string {
    const id = `${threadSegment(threadId)}-${randomUUID()}-html`;
    writeFileSync(join(this.dir, id), html, "utf8");
    return id;
  }

  /**
   * Gives a sent message's pending uploads thread-scoped ids, as upstream does, so releasing the
   * pending id later leaves the sent copy alone. Other ids pass through.
   */
  claim(threadId: string, attachments: ReadonlyArray<Record<string, unknown>>) {
    return attachments.map((attachment) => {
      const id = String(attachment.id ?? "");
      const from = id.startsWith(`${PENDING}-`) ? this.pathOf(id) : null;
      if (!from) return attachment;
      const claimed = `${threadSegment(threadId)}-${id.slice(PENDING.length + 1)}`;
      copyFileSync(from, join(this.dir, claimed));
      return { ...attachment, id: claimed };
    });
  }

  /** Deletes an upload nothing has sent yet; sent attachments stay with their message. */
  removePending(attachmentId: string): void {
    if (!attachmentId.startsWith(`${PENDING}-`)) return;
    const path = this.pathOf(attachmentId);
    if (path) rmSync(path, { force: true });
  }

  private sweep(): void {
    const now = Date.now();
    for (const [token, slot] of this.slots) if (slot.expiresAt < now) this.slots.delete(token);
  }

  /** Ids on disk, for tests and cleanup. */
  ids(): string[] {
    return readdirSync(this.dir);
  }
}

export function attachmentHandlers(store: AttachmentStore): PlainHandlers {
  return {
    "attachments.createUploadUrl": async (input: {
      type?: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    }) => store.mintUpload(input),
    "attachments.delete": async (input: { attachmentId: string }) => {
      store.removePending(input.attachmentId);
    },
    "assets.persistChatAttachments": async (input: {
      threadId: string;
      attachments: ReadonlyArray<{ name: string; mimeType: string; dataUrl: string; id?: string }>;
    }) => {
      try {
        return {
          attachments: input.attachments.map((attachment) => store.persistInline(input.threadId, attachment)),
        };
      } catch (cause) {
        throw new PersistChatAttachmentsError({ message: String((cause as Error).message ?? cause) });
      }
    },
  };
}
