// A Bun ServerWebSocket seen through the browser WebSocket shape that effect's
// `Socket.fromWebSocket` reads. Bun delivers events to the server's websocket handlers,
// not to the socket, so the server feeds them in through `deliver*`.
import type { ServerWebSocket } from "bun";

type EventType = "open" | "message" | "error" | "close";
type Listener = (event: unknown) => void;

export class BunWebSocketShim {
  readyState = 1;
  readonly binaryType = "arraybuffer";
  private readonly listeners = new Map<EventType, Set<{ fn: Listener; once: boolean }>>();

  constructor(private readonly ws: ServerWebSocket<unknown>) {}

  addEventListener(type: EventType, fn: Listener, options?: { readonly once?: boolean }): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add({ fn, once: options?.once === true });
  }

  removeEventListener(type: EventType, fn: Listener): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) if (entry.fn === fn) set.delete(entry);
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.readyState !== 1) return;
    this.ws.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.ws.close(code, reason);
  }

  deliverMessage(data: string | Buffer): void {
    const payload = typeof data === "string" ? data : new Uint8Array(data);
    this.emit("message", { data: payload });
  }

  deliverClose(code: number, reason: string): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  private emit(type: EventType, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn(event);
    }
  }
}
