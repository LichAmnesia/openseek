// Adapted from pingdotgg/t3code apps/server/src/orchestration-v2/CommandOutputHub.ts@962ed9cb (MIT). See NOTICE.
// Live output of running shell commands for expanded rows (`orchestration.subscribeCommandOutput`):
// a bounded terminal tail per command, never persisted; the settled item's output ends the stream.
import {
  appendTerminalOutputScreen,
  EMPTY_TERMINAL_OUTPUT_SCREEN,
  formatTerminalOutput,
  normalizeTerminalOutput,
  type TerminalOutputScreenState,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputResumeText,
} from "@openseek-gui/shared/terminalOutput";

const FRAME_INTERVAL_MS = 100;
const REPLACE_INTERVAL_MS = 500;
const MAX_APPEND_CHARS = 16 * 1024;
const MAX_LIVE_COMMANDS = 64;
const MAX_FINISHED_COMMANDS = 16;
const MAX_FINAL_SOURCE_CHARS = TERMINAL_OUTPUT_TAIL_CHARS * 4;

export interface CommandOutputTarget {
  readonly threadId: string;
  readonly itemId: string;
}

export interface CommandOutputFrame {
  readonly kind: "replace" | "append";
  readonly text: string;
  readonly truncated: boolean;
  readonly running: boolean;
}

/** The command item as the thread holds it: null when it is gone. */
export type CommandItemState = { readonly running: boolean; readonly output?: string } | null;

interface Subscriber {
  pendingAppend: string;
  needsReplace: boolean;
  overflowed: boolean;
  wake: () => void;
}

const keyOf = (target: CommandOutputTarget) => `${target.threadId}\u0000${target.itemId}`;

function persistedOutput(output: string | undefined) {
  if (output === undefined) return { text: "", truncated: false };
  let source = output;
  if (output.length > MAX_FINAL_SOURCE_CHARS) {
    // Cut at a newline to avoid splitting escape sequences.
    source = output.slice(output.length - MAX_FINAL_SOURCE_CHARS);
    const newline = source.indexOf("\n");
    if (newline !== -1 && source.length - (newline + 1) >= TERMINAL_OUTPUT_TAIL_CHARS) {
      source = source.slice(newline + 1);
    }
  }
  const normalized = normalizeTerminalOutput(source);
  return { text: normalized.text, truncated: normalized.truncated || source.length !== output.length };
}

function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number, onEvict?: (key: string) => void) {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  const oldest = map.keys().next().value!;
  map.delete(oldest);
  onEvict?.(oldest);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export class CommandOutputHub {
  private readonly tails = new Map<string, TerminalOutputScreenState>();
  private readonly finished = new Map<string, TerminalOutputScreenState>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  constructor(private readonly itemState: (target: CommandOutputTarget) => CommandItemState) {}

  append(target: CommandOutputTarget, chunk: string): void {
    if (chunk.length === 0) return;
    const key = keyOf(target);
    const tail = appendTerminalOutputScreen(this.tails.get(key) ?? EMPTY_TERMINAL_OUTPUT_SCREEN, chunk);
    setBounded(this.tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
      // Eviction invalidates viewers' state; resync on their next frame.
      for (const subscriber of this.subscribers.get(oldest) ?? []) {
        subscriber.needsReplace = true;
        subscriber.pendingAppend = "";
      }
    });
    for (const subscriber of this.subscribers.get(key) ?? []) {
      if (!subscriber.needsReplace) {
        subscriber.pendingAppend += chunk;
        if (subscriber.pendingAppend.length > MAX_APPEND_CHARS) {
          subscriber.needsReplace = true;
          subscriber.overflowed = true;
          subscriber.pendingAppend = "";
        }
      }
      subscriber.wake();
    }
  }

  /** The command settled: viewers get its final output and their streams end. */
  finish(target: CommandOutputTarget): void {
    const key = keyOf(target);
    const tail = this.tails.get(key);
    if (tail !== undefined) {
      this.tails.delete(key);
      setBounded(this.finished, key, tail, MAX_FINISHED_COMMANDS);
    }
    for (const subscriber of this.subscribers.get(key) ?? []) subscriber.wake();
  }

  async *subscribe(target: CommandOutputTarget, signal: AbortSignal): AsyncIterable<CommandOutputFrame> {
    const key = keyOf(target);
    let woken = true;
    let resolveWake: (() => void) | null = null;
    const subscriber: Subscriber = {
      pendingAppend: "",
      needsReplace: true,
      overflowed: false,
      wake: () => {
        woken = true;
        resolveWake?.();
      },
    };
    const set = this.subscribers.get(key) ?? new Set<Subscriber>();
    this.subscribers.set(key, set);
    set.add(subscriber);
    const onAbort = () => subscriber.wake();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      let lastFrameAt: number | undefined;
      let throttle = FRAME_INTERVAL_MS;
      while (!signal.aborted) {
        if (!woken) {
          await new Promise<void>((resolve) => {
            resolveWake = resolve;
          });
        }
        resolveWake = null;
        woken = false;
        if (signal.aborted) return;
        const since = lastFrameAt === undefined ? Infinity : Date.now() - lastFrameAt;
        if (since < throttle) await sleep(throttle - since, signal);
        lastFrameAt = Date.now();
        throttle = FRAME_INTERVAL_MS;
        const item = this.itemState(target);
        const tail = this.tails.get(key) ?? this.finished.get(key);
        if (item === null || !item.running) {
          if (item?.output === undefined && tail !== undefined) {
            const formatted = formatTerminalOutput(tail);
            yield { kind: "replace", text: formatted.text, truncated: formatted.truncated, running: false };
          } else {
            yield { kind: "replace", ...persistedOutput(item?.output), running: false };
          }
          return;
        }
        if (subscriber.needsReplace || tail === undefined) {
          if (subscriber.overflowed) throttle = REPLACE_INTERVAL_MS;
          subscriber.needsReplace = false;
          subscriber.overflowed = false;
          subscriber.pendingAppend = "";
          yield tail === undefined
            ? { kind: "replace", ...persistedOutput(item.output), running: true }
            : // Include terminal state so clients interpret later appends identically.
              { kind: "replace", text: terminalOutputResumeText(tail), truncated: tail.truncated, running: true };
          continue;
        }
        const text = subscriber.pendingAppend;
        subscriber.pendingAppend = "";
        if (text.length > 0) yield { kind: "append", text, truncated: tail.truncated, running: true };
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(key);
    }
  }
}
