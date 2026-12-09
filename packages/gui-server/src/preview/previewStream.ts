// /api/preview-stream/ws: one viewer of one preview tab. Frames go out as binary JPEG; the viewer
// acks each before the page sends the next, pauses while hidden, and sends its input as JSON.
import type { ServerWebSocket } from "bun";

import type { PreviewManager, PreviewTab, PreviewViewer } from "./previewManager.ts";

export const PREVIEW_STREAM_SOCKET_PATH = "/api/preview-stream/ws";

export interface PreviewSocketData {
  readonly url: string;
  viewer?: PreviewViewer;
  tab?: PreviewTab;
}

export function previewStreamSocket(manager: PreviewManager) {
  return {
    open(ws: ServerWebSocket<PreviewSocketData>) {
      const url = new URL(ws.data.url);
      const threadId = url.searchParams.get("threadId") ?? "";
      const tabId = url.searchParams.get("tabId") ?? "";
      const size = (name: string) => Math.max(1, Number.parseInt(url.searchParams.get(name) ?? "1920", 10) || 1920);
      const viewer: PreviewViewer = {
        paused: url.searchParams.get("paused") === "true",
        sendJson: (message) => ws.send(JSON.stringify(message)),
        sendFrame: (jpeg) => ws.send(jpeg),
        close: (code, reason) => ws.close(code, reason),
      };
      const tab = manager.attach(threadId, tabId, viewer, { maxWidth: size("maxWidth"), maxHeight: size("maxHeight") });
      if (!tab) {
        ws.close(4404, "unknown preview tab");
        return;
      }
      ws.data.viewer = viewer;
      ws.data.tab = tab;
    },
    message(ws: ServerWebSocket<PreviewSocketData>, raw: string | Buffer) {
      const { viewer, tab } = ws.data;
      if (!viewer || !tab || typeof raw !== "string") return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === "ack") return manager.ack(tab);
      if (message.type === "pause") {
        viewer.paused = true;
        return;
      }
      if (message.type === "resume") {
        viewer.paused = false;
        if (tab.lastFrame) viewer.sendFrame(tab.lastFrame);
        return;
      }
      void manager.input(tab, message, viewer);
    },
    close(ws: ServerWebSocket<PreviewSocketData>) {
      const { viewer, tab } = ws.data;
      if (viewer && tab) manager.detach(tab, viewer);
    },
  };
}
