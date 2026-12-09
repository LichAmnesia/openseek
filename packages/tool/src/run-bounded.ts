// Run a command that always comes back (OPEN-ISSUES P10). Waiting for the child's pipes alone can hang
// forever: killing the shell leaves its foreground child running and holding them, and that child is
// then an orphan, so nothing looks like it is still running.

/** From SIGTERM to SIGKILL. */
export const KILL_GRACE_MS = 2_000;
/** How long the pipes may stay open once there is nothing left to wait for. */
export const PIPE_GRACE_MS = 2_000;

export interface BoundedResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** We stopped reading while something still held the pipes: a background process, or one that left the group. */
  pipesHeld: boolean;
}

async function collect(stream: ReadableStream<Uint8Array>, sink: { text: string }, cancels: Array<() => void>): Promise<void> {
  const reader = stream.getReader();
  cancels.push(() => void reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sink.text += decoder.decode(value, { stream: true });
    }
    sink.text += decoder.decode();
  } catch {
    // Cancelled, or the stream broke: what arrived so far is what there is.
  }
}

/**
 * The env of a command the model runs. OSP_EXECUTION_ID names the worker's own run: an `agent run` started from a
 * command is another run. Passed explicitly, as Bun.spawn's default does not follow a delete from process.env.
 */
export function commandEnv(): Record<string, string | undefined> {
  const { OSP_EXECUTION_ID: _ownRun, ...env } = process.env;
  return env;
}

/** Own process group, so a timeout or abort reaches everything the command started. Throws only if the spawn fails. */
export async function runBounded(argv: string[], o: { cwd: string; abort: AbortSignal; timeoutMs: number }): Promise<BoundedResult> {
  const proc = Bun.spawn(argv, { cwd: o.cwd, env: commandEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      // The whole group is gone.
    }
  };

  const out = { text: "" };
  const err = { text: "" };
  const cancels: Array<() => void> = [];
  let exitCode: number | null = null;
  let exited = false;
  let pipesClosed = false;
  let timedOut = false;
  let aborted = false;
  let stopping = false;

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  await new Promise<void>((finish) => {
    const stop = () => {
      if (stopping) return;
      stopping = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
      timers.push(setTimeout(finish, KILL_GRACE_MS + PIPE_GRACE_MS));
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    o.abort.addEventListener("abort", onAbort, { once: true });
    if (o.abort.aborted) onAbort();
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, o.timeoutMs),
    );
    void proc.exited.then((code) => {
      exitCode = typeof code === "number" ? code : null;
      exited = true;
      if (pipesClosed) finish();
      else if (!stopping) timers.push(setTimeout(finish, PIPE_GRACE_MS));
    });
    void Promise.all([collect(proc.stdout, out, cancels), collect(proc.stderr, err, cancels)]).then(() => {
      pipesClosed = true;
      if (exited) finish();
    });
  });
  for (const t of timers) clearTimeout(t);
  for (const cancel of cancels) cancel();
  proc.unref();
  return { stdout: out.text, stderr: err.text, exitCode, timedOut, aborted, pipesHeld: !pipesClosed };
}

/** The note that goes with the output when something kept the pipes open. */
export const PIPES_HELD_NOTE = "\n## note\nA process started by this command is still running and holds its output; anything it prints from now on is not captured.";
