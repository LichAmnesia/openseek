// Process plumbing for native agent CLIs (claude, codex app-server, ACP agents). Each worker owns its agent process:
// it is spawned in its own process group, and stopping it kills that group plus every descendant that left it
// (agents run shell tools that may call setsid). Nothing here reads the agent's credentials or config.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface AgentProc {
  pid: number;
  /** One callback per complete stdout line (no trailing newline). */
  onLine(cb: (line: string) => void): void;
  write(text: string): void;
  endInput(): void;
  /** Exit code (signal → 128+n). Resolves once stdout is drained. */
  exited: Promise<number>;
  /** Last ~8 KB of stderr, for error messages. */
  stderrTail(): string;
  /** Snapshot the process tree now (call at the agent's last sign of life, e.g. its final result). */
  track?(): void;
  /** Kill the whole tree; resolves true once nothing of it is left. */
  kill(): Promise<boolean>;
}

export type SpawnAgent = (
  cmd: string[],
  opts: { cwd: string; env?: Record<string, string | undefined> },
) => AgentProc;

/** Resolve a CLI from PATH, then the usual install dirs (a launchd daemon's PATH may lack them). */
export function findBinary(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (name.includes("/")) return name;
  const dirs = [
    ...(env.PATH ?? "").split(delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local", "bin"),
    join(homedir(), ".bun", "bin"),
  ];
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, name);
    if (existsSync(p)) return p;
  }
  return name;
}

export interface PsRow {
  ppid: number;
  pgid: number;
  /** Start time, epoch seconds. */
  start: number;
  zombie: boolean;
}

/** One `ps` snapshot of every process, in the C locale (lstart is locale-dependent otherwise). */
/** How the process table is read (tests swap it to simulate a failing ps). */
export const psRunner = {
  run: (): { exitCode: number; stdout: { toString(): string }; stderr: { toString(): string } } =>
    Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C", TZ: "UTC0" },
    }),
};

export function psTable(): Map<number, PsRow> {
  // lstart in the C locale and UTC, parsed as UTC: the caller's locale and time zone do not matter. A failed or
  // implausible snapshot throws: an empty table would read as "everything is dead".
  const r = psRunner.run();
  if (r.exitCode !== 0)
    throw new Error(`ps failed (exit ${r.exitCode}): ${r.stderr.toString().trim().slice(0, 200)}`);
  const map = new Map<number, PsRow>();
  for (const line of r.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const start = Date.parse(`${m[5] as string} GMT`) / 1000;
    if (!Number.isFinite(start)) continue;
    map.set(Number(m[1]), {
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      start,
      zombie: (m[4] as string).startsWith("Z"),
    });
  }
  if (!map.has(process.pid))
    throw new Error("ps snapshot does not list this process: cannot judge which processes run");
  return map;
}

/** Every descendant of pid in the snapshot. */
export function descendants(pid: number, t: Map<number, PsRow> = psTable()): number[] {
  const kids = new Map<number, number[]>();
  for (const [p, row] of t) {
    const list = kids.get(row.ppid) ?? [];
    list.push(p);
    kids.set(row.ppid, list);
  }
  const seen: number[] = [];
  const stack = [pid];
  while (stack.length) {
    const cur = stack.pop() as number;
    for (const k of kids.get(cur) ?? []) {
      if (seen.includes(k)) continue;
      seen.push(k);
      stack.push(k);
    }
  }
  return seen;
}

/** Members of a process group in the snapshot (orphans re-parented to launchd keep their pgid). */
export function groupMembers(pgid: number, t: Map<number, PsRow> = psTable()): number[] {
  return [...t].filter(([, r]) => r.pgid === pgid).map(([p]) => p);
}

/** Running (a zombie that only waits to be reaped does not count). */
export function alive(pid: number, t: Map<number, PsRow> = psTable()): boolean {
  const r = t.get(pid);
  return r !== undefined && !r.zombie;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // gone already
  }
}

/** Start time (epoch seconds) of a running process, or null when it is gone. */
export function procStart(pid: number, t: Map<number, PsRow> = psTable()): number | null {
  const r = t.get(pid);
  return r && !r.zombie ? r.start : null;
}

/** What a worker records about the agent it started (never env or args: they may carry user data). */
export function procEvent(pid: number): { pid: number; worker: number; start: number | null } {
  return { pid, worker: process.pid, start: procStart(pid) };
}

/**
 * The processes of one agent, each with the start time it had when first seen. Membership is only ever ADDED while
 * it can be proven: descendants of the live leader, and members of the leader's group — also right after the leader
 * exited (this worker saw it exit, so its group id cannot have been recycled yet; members must have started no
 * earlier than the leader). A pid is only signalled while its start time still matches.
 */
export class ProcTracker {
  readonly known = new Map<number, number>();
  private leaderStart: number | null = null;
  constructor(readonly leader: number) {}

  track(t: Map<number, PsRow> = psTable()): void {
    const lead = t.get(this.leader);
    if (lead && !lead.zombie) {
      if (this.leaderStart === null) this.leaderStart = lead.start;
      else if (lead.start !== this.leaderStart) return; // the leader's pid belongs to someone else now
      this.add(this.leader, t);
      for (const p of descendants(this.leader, t)) this.add(p, t);
    }
    if (this.leaderStart === null) return;
    for (const p of groupMembers(this.leader, t)) {
      const r = t.get(p);
      if (r && r.start >= this.leaderStart) this.add(p, t);
    }
  }

  private add(p: number, t: Map<number, PsRow>): void {
    const r = t.get(p);
    if (!r || r.zombie) return;
    // A recorded pid that now has another start time is a different process: record the new one only if it was
    // proven to belong to the agent by this very sample (the caller only adds proven members).
    this.known.set(p, r.start);
  }

  /** Recorded processes that still run as the same process. */
  live(t: Map<number, PsRow> = psTable()): number[] {
    return [...this.known]
      .filter(([p, st]) => {
        const r = t.get(p);
        return r !== undefined && !r.zombie && r.start === st;
      })
      .map(([p]) => p);
  }
}

/** SIGTERM, then after `graceMs` SIGKILL, every live tracked process. True once none is left. */
export async function killTracked(tr: ProcTracker, graceMs = 3000): Promise<boolean> {
  let t = psTable();
  tr.track(t);
  for (const p of tr.live(t)) signal(p, "SIGTERM");
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    await Bun.sleep(250);
    t = psTable();
    tr.track(t); // late children of a still-living leader
    const left = tr.live(t);
    if (!left.length) return true;
    for (const p of left) signal(p, "SIGTERM");
  }
  for (let round = 0; round < 3; round++) {
    t = psTable();
    tr.track(t);
    const left = tr.live(t);
    if (!left.length) return true;
    for (const p of left) signal(p, "SIGKILL");
    await Bun.sleep(200);
  }
  return tr.live().length === 0;
}

/** Kill a live process tree (leader, descendants, its group). */
export async function killTree(pid: number, graceMs = 3000): Promise<boolean> {
  const tr = new ProcTracker(pid);
  tr.track();
  return killTracked(tr, graceMs);
}

export const realSpawnAgent: SpawnAgent = (cmd, opts) => {
  const [bin, ...args] = cmd as [string, ...string[]];
  const child = spawn(findBinary(bin, opts.env ?? process.env), args, {
    cwd: opts.cwd,
    env: (opts.env ?? process.env) as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true, // own process group, so the whole tree can be stopped
  });
  // Remember the agent's whole tree while it runs: children that leave its group (setsid, daemonizing dev
  // servers) are re-parented once it exits and could not be found afterwards.
  const tracker = new ProcTracker(child.pid ?? -1);
  const safeTrack = () => {
    try {
      tracker.track();
    } catch {
      // a failed sample: the next one (or the kill) retries; kill() fails closed if ps keeps failing
    }
  };
  const tick = child.pid ? setInterval(safeTrack, 1000) : null;
  tick?.unref();
  if (child.pid) safeTrack();
  const listeners: ((l: string) => void)[] = [];
  let buf = "";
  let err = "";
  const flush = (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line) for (const cb of listeners) cb(line);
    }
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (c: string) => flush(c));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (c: string) => {
    err = (err + c).slice(-8192);
  });
  child.stdin?.on("error", () => undefined); // EPIPE when the agent exits early
  const exited = new Promise<number>((res) => {
    let code: number | null = null;
    let closed = false;
    child.on("error", (e) => {
      err = (err + String(e.message)).slice(-8192);
      res(127);
    });
    child.on("exit", (c, s) => {
      // The group still exists right after its leader exits and cannot have been recycled: sample it now.
      safeTrack();
      if (tick) clearInterval(tick);
      const sigs: Record<string, number> = { SIGTERM: 15, SIGKILL: 9, SIGINT: 2 };
      code = c ?? (s ? 128 + (sigs[s] ?? 1) : 1);
      if (closed) res(code);
      // A background process the agent left may hold stdout open forever: drain briefly, then go on without it.
      else {
        const done = code;
        setTimeout(() => {
          if (buf) flush("\n");
          res(done);
        }, 2000);
      }
    });
    child.stdout?.on("close", () => {
      closed = true;
      if (buf) flush("\n");
      if (code !== null) res(code);
    });
  });
  return {
    pid: child.pid ?? -1,
    onLine: (cb) => listeners.push(cb),
    write: (t) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(t);
    },
    endInput: () => child.stdin?.end(),
    exited,
    stderrTail: () => err,
    track: safeTrack,
    // A kill that cannot read the process table cannot prove anything stopped: report survivors (blocked hold).
    kill: async () => (child.pid ? killTracked(tracker).catch(() => false) : true),
  };
};
