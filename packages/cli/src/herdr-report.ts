// Herdr pane-state reporting (AGENT-RUNTIME C6).
//
// When OpenSeek runs inside a Herdr pane, Herdr injects HERDR_ENV=1,
// HERDR_PANE_ID and HERDR_BIN_PATH. We tell Herdr what the agent is doing by
// shelling out to `$HERDR_BIN_PATH pane report-agent ...`. Rules:
//   - never block the agent: each report is a background child process with a
//     hard timeout, failures are ignored;
//   - at most one report in flight; while one runs, only the NEWEST pending
//     report is kept (older pending ones are dropped);
//   - every call carries a `--seq` that strictly increases within a process
//     and across restarts (ms timestamp × 1000 + monotonic bump);
//   - outside Herdr every method is a no-op.

export type HerdrState = "idle" | "working" | "blocked";

/** Minimal subset of a spawned child process the reporter relies on. */
export interface HerdrChild {
  exited: Promise<unknown>;
  kill(): void;
}

/** Bun.spawn-compatible launcher; injectable for tests. */
export type HerdrSpawnFn = (cmd: string[]) => HerdrChild;

export interface HerdrReporter {
  /** True when Herdr env is present and reports are actually sent. */
  readonly enabled: boolean;
  idle(): void;
  working(): void;
  blocked(message: string): void;
  /** Drop pending reports, send release-agent, resolve when it finished or timed out. */
  release(): Promise<void>;
  /** Resolve once no report is in flight or pending (tests / shutdown). */
  drain(): Promise<void>;
}

export interface HerdrReporterOptions {
  /** Kill a report child after this many ms. Default 2000. */
  timeoutMs?: number;
  /** Clock for seq derivation. Default Date.now. */
  now?: () => number;
}

const SOURCE = "openseek";
const AGENT = "openseek";
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_MESSAGE_CHARS = 200;

// Module-level so multiple reporters in one process (runInteractive is
// re-entered on /model or /provider switches) still never reuse a seq.
let lastSeq = 0;

/** Next strictly increasing seq: max(previous + 1, now × 1000). */
export function nextHerdrSeq(now: () => number = Date.now): number {
  lastSeq = Math.max(lastSeq + 1, Math.floor(now()) * 1000);
  return lastSeq;
}

/** Test-only: reset the module seq floor. */
export function _resetHerdrSeqForTests(): void {
  lastSeq = 0;
}

const defaultSpawn: HerdrSpawnFn = (cmd) =>
  Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });

const NOOP_REPORTER: HerdrReporter = {
  enabled: false,
  idle() {},
  working() {},
  blocked() {},
  release: () => Promise.resolve(),
  drain: () => Promise.resolve(),
};

interface PendingReport {
  state: HerdrState;
  message?: string;
}

export function createHerdrReporter(
  env: Record<string, string | undefined> = process.env,
  spawnFn: HerdrSpawnFn = defaultSpawn,
  options: HerdrReporterOptions = {},
): HerdrReporter {
  const paneId = env.HERDR_PANE_ID;
  const bin = env.HERDR_BIN_PATH;
  if (env.HERDR_ENV !== "1" || !paneId || !bin) return NOOP_REPORTER;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const identity = ["--source", SOURCE, "--agent", AGENT];

  let inflight: Promise<void> | null = null;
  let pending: PendingReport | null = null;
  let lastKey: string | null = null;
  let released = false;

  // Spawn one child and wait for it (bounded by timeoutMs). Never rejects.
  const runOnce = async (args: string[]): Promise<void> => {
    let child: HerdrChild;
    try {
      child = spawnFn([bin, "pane", ...args, "--seq", String(nextHerdrSeq(now))]);
    } catch {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // already gone
        }
        resolve();
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([child.exited.then(() => undefined), timedOut]);
    } catch {
      // report failures are irrelevant to the agent
    } finally {
      clearTimeout(timer);
    }
  };

  const reportArgs = (r: PendingReport): string[] => {
    const args = ["report-agent", paneId, ...identity, "--state", r.state];
    if (r.message) args.push("--message", r.message);
    return args;
  };

  const pump = async (): Promise<void> => {
    while (pending && !released) {
      const next = pending;
      pending = null;
      await runOnce(reportArgs(next));
    }
  };

  const enqueue = (state: HerdrState, message?: string): void => {
    if (released) return;
    const trimmed = message?.slice(0, MAX_MESSAGE_CHARS);
    const key = `${state}\u0000${trimmed ?? ""}`;
    if (key === lastKey) return;
    lastKey = key;
    pending = { state, message: trimmed };
    if (inflight) return;
    const run = pump().finally(() => {
      inflight = null;
    });
    inflight = run;
  };

  return {
    enabled: true,
    idle: () => enqueue("idle"),
    working: () => enqueue("working"),
    blocked: (message) => enqueue("blocked", message),
    async release() {
      if (released) return;
      released = true;
      pending = null;
      // No need to wait for an in-flight report: release carries a higher
      // seq, so Herdr discards the older report even if it lands later.
      await runOnce(["release-agent", paneId, ...identity]);
    },
    async drain() {
      while (inflight) await inflight;
    },
  };
}
