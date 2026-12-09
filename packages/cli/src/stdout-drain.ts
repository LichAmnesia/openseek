// Piped output must survive exit. Once anything touches process.stdout (a dependency does), Bun makes a pipe
// non-blocking: console.log then drops what does not fit the 64 KB pipe buffer, whenever the process exits, and
// process.exit() also loses process.stdout.write() data still queued. So when stdout is not a terminal, console output
// goes through process.stdout.write, every write is counted, and the CLI waits for them before it exits.

import { format } from "node:util";

/** A reader that holds the pipe open and never reads must not hang the CLI for ever. */
const DRAIN_LIMIT_MS = 5 * 60_000;

let pending = 0;
let waiters: Array<() => void> = [];
let installed = false;

const settled = () => {
  pending = Math.max(0, pending - 1);
  if (pending === 0) {
    for (const w of waiters) w();
    waiters = [];
  }
};

export function installStdoutDrain(stream: NodeJS.WriteStream = process.stdout): void {
  if (installed || stream.isTTY) return;
  installed = true;
  const write = stream.write.bind(stream) as (chunk: string | Uint8Array, cb: (e?: Error | null) => void) => boolean;
  stream.write = ((chunk: string | Uint8Array, a?: unknown, b?: unknown) => {
    const cb = (typeof a === "function" ? a : b) as ((e?: Error | null) => void) | undefined;
    pending += 1;
    return write(chunk, (e) => {
      settled();
      cb?.(e);
    });
  }) as typeof stream.write;
  // The reader went away (`| head`): nothing left to wait for, and no crash.
  stream.on("error", () => {
    pending = 0;
    for (const w of waiters) w();
    waiters = [];
  });
  const log = (...args: unknown[]) => void stream.write(`${format(...args)}\n`);
  console.log = log;
  console.info = log;
  console.debug = log;
}

export async function drainStdout(limitMs = DRAIN_LIMIT_MS): Promise<void> {
  if (pending === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    new Promise<void>((res) => waiters.push(res)),
    new Promise<void>((res) => {
      timer = setTimeout(res, limitMs);
    }),
  ]);
  clearTimeout(timer);
}
