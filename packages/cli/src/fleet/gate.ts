// Gate runner: a stage's `gate` shell command, run in the job cwd after the
// worker reports done. Exit 0 = pass. Output tail is fed back to the worker
// verbatim on failure so it can fix the actual problem. Each command gets its
// own process group: a timeout must also end what the shell started (a build, a
// preview server, Chrome), or their open pipes keep the runner waiting past it.

export interface GateResult {
  ok: boolean;
  code: number | null;
  output: string;
  timedOut: boolean;
}

export type GateRunner = (cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number) => Promise<GateResult>;

const TAIL = 4000;
/** After SIGTERM to the group: how long before SIGKILL. */
const KILL_GRACE_MS = 2000;

const live = new Set<number>();

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone.
  }
}

/** End every command still running (daemon exiting without waiting for gates; they re-run after adoption). */
export function killActiveGates(): void {
  for (const pid of live) killGroup(pid, "SIGKILL");
}

export const runGate: GateRunner = async (cmd, cwd, env, timeoutMs) => {
  const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  live.add(proc.pid);
  let timedOut = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(proc.pid, "SIGTERM");
    grace = setTimeout(() => killGroup(proc.pid, "SIGKILL"), KILL_GRACE_MS);
  }, timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  clearTimeout(grace);
  live.delete(proc.pid);
  const both = `${out}${err ? `\n[stderr]\n${err}` : ""}`.trim();
  return {
    ok: !timedOut && code === 0,
    code: timedOut ? null : code,
    output: both.length > TAIL ? `…${both.slice(-TAIL)}` : both,
    timedOut,
  };
};
