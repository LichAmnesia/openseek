// Browser broker (FLEET.md §15, S-1). Chrome cannot start inside the worker's
// Seatbelt sandbox: its helpers cannot initialize their own sandbox when nested,
// whatever the flags. So the daemon, which is not sandboxed, starts one Chrome per
// run of a `browser: true` stage and passes the CDP address to the worker, which
// stays sandboxed and only talks to it over the network. Each Chrome has a row in
// the ledger from the moment it is spawned, so a restarted daemon can reap it.
//
// What this does and does not protect: the worker's own processes keep the write
// limits, but CDP is a capability. A worker can make this Chrome read file:// URLs
// or download into any path the daemon's user can write.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pidAlive } from "../agent/status.ts";
import { realPath } from "../agent/sandbox.ts";
import type { RunRow } from "../agent/store.ts";
import { TERMINAL } from "../agent/store.ts";
import type { BrowserRow, FleetLedger, JobRow } from "./ledger.ts";

export interface BrowserProc {
  pid: number;
  userDataDir: string;
  /** The DevTools WebSocket URL; rejects when Chrome does not come up. */
  ready: Promise<string>;
}

export interface BrowserLauncher {
  /** Must return at once: the caller records pid + dir before waiting, so a crash cannot leak the process. */
  spawn(): BrowserProc;
  /** Kill the Chrome and its helpers, then remove its temp dir. Safe to call for a process that is already gone. */
  stop(pid: number, userDataDir: string): Promise<void>;
}

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const READY_TIMEOUT_MS = 20_000;
const TERM_WAIT_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const DIR_PREFIX = "fleet-chrome-";

export function chromePath(env: Record<string, string | undefined> = process.env): string | null {
  if (env.FLEET_CHROME) return existsSync(env.FLEET_CHROME) ? env.FLEET_CHROME : null;
  if (existsSync(MAC_CHROME)) return MAC_CHROME;
  return Bun.which("chromium") ?? Bun.which("chromium-browser") ?? Bun.which("google-chrome");
}

async function readCdpUrl(dir: string, exited: () => string | null, timeoutMs: number): Promise<string> {
  const file = join(dir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const gone = exited();
    if (gone) throw new Error(`${gone}${chromeLogTail(dir)}`);
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, "utf8").split("\n");
      if (port && path) return `ws://127.0.0.1:${port.trim()}${path.trim()}`;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Chrome wrote no DevToolsActivePort within ${timeoutMs} ms${chromeLogTail(dir)}`);
}

function chromeLogTail(dir: string): string {
  try {
    return `; log: ${readFileSync(join(dir, "chrome.log"), "utf8").slice(-500)}`;
  } catch {
    return "";
  }
}

/** Processes whose command line names this Chrome's private dir: the browser, its helpers and crashpad. */
async function processesUsing(dir: string): Promise<number[]> {
  const p = Bun.spawn(["ps", "-axww", "-o", "pid=,command="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    if (!line.includes(dir)) continue;
    const pid = Number.parseInt(line.trim(), 10);
    if (pid > 1 && pid !== process.pid) pids.push(pid);
  }
  return pids;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
}

async function waitGone(dir: string, ms: number): Promise<number[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = await processesUsing(dir);
    if (left.length === 0 || Date.now() >= deadline) return left;
    await Bun.sleep(100);
  }
}

export function chromeBroker(env: Record<string, string | undefined> = process.env): BrowserLauncher {
  return {
    spawn() {
      const path = chromePath(env);
      if (!path) return { pid: 0, userDataDir: "", ready: Promise.reject(new Error("Chrome not found: set FLEET_CHROME")) };
      const userDataDir = realPath(mkdtempSync(join(tmpdir(), DIR_PREFIX)));
      const fd = openSync(join(userDataDir, "chrome.log"), "a");
      const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "about:blank"];
      // detached: its own process group for the kill, and it outlives a daemon restart along with its worker.
      const child = spawn(path, args, { detached: true, stdio: ["ignore", fd, fd] });
      closeSync(fd);
      child.unref();
      let gone: string | null = null;
      child.once("error", (e) => {
        gone = `Chrome failed to start: ${e.message}`;
      });
      child.once("exit", (code, sig) => {
        gone = `Chrome exited early (${sig ?? code})`;
      });
      return { pid: child.pid ?? 0, userDataDir, ready: readCdpUrl(userDataDir, () => gone, READY_TIMEOUT_MS) };
    },
    async stop(pid, userDataDir) {
      if (!userDataDir) return;
      // The dir in the command line proves identity: after a reboot the recorded pid may be someone else's.
      const procs = await processesUsing(userDataDir);
      if (pid > 1 && procs.includes(pid)) signal(-pid, "SIGTERM");
      else for (const p of procs) signal(p, "SIGTERM");
      const left = await waitGone(userDataDir, TERM_WAIT_MS);
      if (left.length > 0) {
        if (pid > 1 && procs.includes(pid)) signal(-pid, "SIGKILL");
        for (const p of left) signal(p, "SIGKILL");
        const stuck = await waitGone(userDataDir, KILL_WAIT_MS);
        if (stuck.length > 0) throw new Error(`Chrome processes survived SIGKILL: ${stuck.join(" ")}`);
      }
      if (basename(userDataDir).startsWith(DIR_PREFIX)) rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

export type BrowserState = { state: "starting" } | { state: "failed"; error: string } | { state: "ready"; env: Record<string, string> };

export interface BrowserPoolDeps {
  ledger: FleetLedger;
  launcher: BrowserLauncher;
  pipeline: () => string;
  getRun: (id: string) => RunRow | null;
  /** Is this job still waiting to be launched on a browser stage? */
  wantsBrowser: (job: JobRow) => boolean;
  event: (jobId: string | null, kind: string, data: unknown) => void;
  now: () => number;
  /** Register background work so shutdown and tests can wait for it. */
  track: (key: string, work: Promise<void>) => void;
}

/** One Chrome per browser-stage run: prepared before dispatch, bound to the run, reaped when the run ends. */
export class BrowserPool {
  private readonly starting = new Set<number>();
  private readonly stopping = new Set<number>();
  private readonly failed = new Map<string, string>();

  constructor(private readonly d: BrowserPoolDeps) {}

  private rows(): BrowserRow[] {
    return this.d.ledger.browsers(this.d.pipeline());
  }

  /** Start (or find) the job's Chrome. Call once per dispatch attempt until it says ready or failed. */
  prepare(jobId: string): BrowserState {
    const error = this.failed.get(jobId);
    if (error !== undefined) {
      this.failed.delete(jobId);
      return { state: "failed", error };
    }
    const row = this.rows().find((r) => r.job_id === jobId && r.run_id === null);
    if (row) {
      if (this.starting.has(row.id) || this.stopping.has(row.id)) return { state: "starting" };
      if (row.cdp_url && pidAlive(row.pid)) {
        return { state: "ready", env: { FLEET_CDP_URL: row.cdp_url, FLEET_CHROME_PID: String(row.pid) } };
      }
      // Died while waiting, or a restart lost its pending start: replace it.
      this.release(row, "replaced");
      return { state: "starting" };
    }
    let proc: BrowserProc;
    try {
      proc = this.d.launcher.spawn();
    } catch (e) {
      return { state: "failed", error: e instanceof Error ? e.message : String(e) };
    }
    const id = this.d.ledger.addBrowser({
      pipeline: this.d.pipeline(),
      job_id: jobId,
      pid: proc.pid,
      user_data_dir: proc.userDataDir,
      started_at: this.d.now(),
    });
    this.starting.add(id);
    this.d.track(
      `~browser-start:${id}`,
      proc.ready
        .then((url) => {
          this.d.ledger.updateBrowser(id, { cdp_url: url });
          this.d.event(jobId, "browser-up", { pid: proc.pid, dir: proc.userDataDir, url });
          // Sweep skipped it while it started, and a stopping daemon may not sweep again.
          this.starting.delete(id);
          const job = this.d.ledger.job(this.d.pipeline(), jobId);
          const r = this.rows().find((x) => x.id === id);
          if (r && (!job || !this.d.wantsBrowser(job))) this.release(r, "job-moved");
        })
        .catch((e) => {
          this.failed.set(jobId, e instanceof Error ? e.message : String(e));
          this.starting.delete(id);
          const r = this.rows().find((x) => x.id === id);
          if (r) this.release(r, "start-failed");
        })
        .finally(() => this.starting.delete(id)),
    );
    return { state: "starting" };
  }

  /** The worker is launched: from now on the run's lifetime decides when this Chrome dies. */
  bind(jobId: string, runId: string): void {
    const row = this.rows().find((r) => r.job_id === jobId && r.run_id === null);
    if (row) this.d.ledger.updateBrowser(row.id, { run_id: runId });
  }

  /** Reap Chromes whose run ended or whose job moved on. Also the restart reconciliation: state is all in the ledger. */
  sweep(): void {
    for (const row of this.rows()) {
      if (this.starting.has(row.id) || this.stopping.has(row.id)) continue;
      if (row.run_id) {
        const run = this.d.getRun(row.run_id);
        if (!run || TERMINAL.has(run.status)) this.release(row, "run-ended");
        continue;
      }
      const job = this.d.ledger.job(this.d.pipeline(), row.job_id);
      if (!job || !this.d.wantsBrowser(job)) this.release(row, "job-moved");
    }
  }

  private release(row: BrowserRow, reason: string): void {
    this.stopping.add(row.id);
    this.d.track(
      `~browser-stop:${row.id}`,
      this.d.launcher
        .stop(row.pid, row.user_data_dir)
        .then(() => {
          this.d.ledger.deleteBrowser(row.id);
          this.d.event(row.job_id, "browser-down", { pid: row.pid, dir: row.user_data_dir, reason });
        })
        .catch((e) => this.d.event(row.job_id, "browser-stop-failed", { pid: row.pid, dir: row.user_data_dir, error: e instanceof Error ? e.message : String(e) }))
        .finally(() => this.stopping.delete(row.id)),
    );
  }
}
