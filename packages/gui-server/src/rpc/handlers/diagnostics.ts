// Settings → Diagnostics: the server's own process tree, sampled with `ps` while anyone is looking,
// host CPU/memory/disk, database storage and the trace summary. Samples live in a ring buffer
// sized for the longest history window the page asks for.
import { Database } from "bun:sqlite";
import { statfsSync, statSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { DatabaseReclaimError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";

const none = { _tag: "None" } as const;
const some = <T>(value: T) => ({ _tag: "Some", value }) as const;
const iso = (ms: number) => new Date(ms).toISOString();

export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  status: string;
  cpuPercent: number;
  rssBytes: number;
  vszBytes: number;
  cpuTimeMs: number;
  elapsedMs: number;
  elapsed: string;
  command: string;
}

/** `[[dd-]hh:]mm:ss` (etime) or `[hh:]mm:ss.cc` (time) to milliseconds. */
export function parseClock(text: string): number {
  const [days, rest] = text.includes("-") ? text.split("-", 2) : ["0", text];
  const parts = rest!.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, s] = parts as [number, number, number];
  return Math.round(((Number(days) * 24 + h) * 3600 + m * 60 + s) * 1000);
}

export function parsePs(stdout: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = line
      .trim()
      .match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      status: m[4]!,
      cpuPercent: Number(m[5]),
      rssBytes: Number(m[6]) * 1024,
      vszBytes: Number(m[7]) * 1024,
      cpuTimeMs: parseClock(m[8]!),
      elapsedMs: parseClock(m[9]!),
      elapsed: m[9]!,
      command: m[10]!,
    });
  }
  return rows;
}

export interface TreeRow extends PsRow {
  depth: number;
  childPids: number[];
  startTimeMs: number;
}

/** The root and its descendants, depth-first, each with its children and start time. */
export function descendantsOf(rows: PsRow[], rootPid: number, now = Date.now()): TreeRow[] {
  const children = new Map<number, PsRow[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  const root = rows.find((row) => row.pid === rootPid);
  if (!root) return [];
  const out: TreeRow[] = [];
  const visit = (row: PsRow, depth: number) => {
    const kids = children.get(row.pid) ?? [];
    out.push({
      ...row,
      depth,
      childPids: kids.map((kid) => kid.pid),
      startTimeMs: Math.max(0, Math.round((now - row.elapsedMs) / 1000) * 1000),
    });
    for (const kid of kids) visit(kid, depth + 1);
  };
  visit(root, 0);
  return out;
}

async function readPs(): Promise<PsRow[]> {
  const proc = Bun.spawn(
    ["ps", "-axww", "-o", "pid=,ppid=,pgid=,stat=,%cpu=,rss=,vsz=,time=,etime=,command="],
    { stdout: "pipe", stderr: "ignore" },
  );
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  // Leave out the ps that took the sample.
  return parsePs(stdout).filter((row) => row.pid !== proc.pid);
}

interface Sample {
  at: number;
  rows: TreeRow[];
}

const SAMPLE_INTERVAL_MS = 5_000;
const RETAIN_MS = 60 * 60 * 1000;
/** Sampling stops this long after the last reader. */
const DEMAND_TTL_MS = 60_000;

export class ProcessSampler {
  samples: Sample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private demandUntil = 0;
  private listeners = new Set<(sample: Sample) => void>();
  lastError: string | null = null;

  constructor(
    readonly rootPid = process.pid,
    private read: () => Promise<PsRow[]> = readPs,
    readonly intervalMs = SAMPLE_INTERVAL_MS,
  ) {}

  async sampleNow(): Promise<Sample> {
    const at = Date.now();
    try {
      const rows = descendantsOf(await this.read(), this.rootPid, at);
      this.lastError = null;
      const sample = { at, rows };
      this.samples.push(sample);
      while (this.samples.length > 0 && this.samples[0]!.at < at - RETAIN_MS) this.samples.shift();
      for (const listener of this.listeners) listener(sample);
      return sample;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return { at, rows: [] };
    }
  }

  /** Keeps sampling for a while after a read; a subscriber keeps it on until it leaves. */
  touch() {
    this.demandUntil = Date.now() + DEMAND_TTL_MS;
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.listeners.size === 0 && Date.now() > this.demandUntil) return this.stop();
      void this.sampleNow();
    }, this.intervalMs);
  }

  subscribe(listener: (sample: Sample) => void) {
    this.listeners.add(listener);
    this.touch();
    return () => {
      this.listeners.delete(listener);
    };
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async latest(): Promise<Sample> {
    this.touch();
    const last = this.samples.at(-1);
    return last && Date.now() - last.at < this.intervalMs ? last : this.sampleNow();
  }
}

interface WindowInput {
  windowMs: number;
  bucketMs: number;
  sinceTimestamp?: number;
}

export function bucketize(samples: Sample[], input: WindowInput, now = Date.now()) {
  const windowStart = now - input.windowMs;
  const bucketMs = Math.max(input.bucketMs, 1);
  const from =
    input.sinceTimestamp !== undefined && input.sinceTimestamp > windowStart
      ? windowStart + Math.floor((input.sinceTimestamp - windowStart) / bucketMs) * bucketMs
      : windowStart;
  const inWindow = samples.filter((sample) => sample.at >= windowStart);
  const buckets = new Map<number, Sample[]>();
  for (const sample of inWindow) {
    if (sample.at < from) continue;
    const key = windowStart + Math.floor((sample.at - windowStart) / bucketMs) * bucketMs;
    const list = buckets.get(key) ?? [];
    list.push(sample);
    buckets.set(key, list);
  }
  const rows = [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([start, list]) => {
      const cpu = list.map((s) => s.rows.reduce((sum, row) => sum + row.cpuPercent, 0));
      return {
        startedAt: iso(start),
        endedAt: iso(start + bucketMs),
        avgCpuPercent: cpu.reduce((a, b) => a + b, 0) / cpu.length,
        maxCpuPercent: Math.max(...cpu),
        maxRssBytes: Math.max(...list.map((s) => s.rows.reduce((sum, r) => sum + r.rssBytes, 0))),
        maxProcessCount: Math.max(...list.map((s) => s.rows.length)),
      };
    });

  // Per-process summaries across the window, keyed by pid and start time.
  const byKey = new Map<string, { first: number; last: number; rows: TreeRow[] }>();
  for (const sample of inWindow) {
    for (const row of sample.rows) {
      const key = `${row.pid}:${row.startTimeMs}`;
      const entry = byKey.get(key) ?? { first: sample.at, last: sample.at, rows: [] };
      entry.last = sample.at;
      entry.rows.push(row);
      byKey.set(key, entry);
    }
  }
  const summaries = [...byKey.entries()].map(([key, entry]) => {
    const latest = entry.rows.at(-1)!;
    const cpu = entry.rows.map((row) => row.cpuPercent);
    return {
      key,
      latest,
      first: entry.first,
      last: entry.last,
      currentCpuPercent: latest.cpuPercent,
      avgCpuPercent: cpu.reduce((a, b) => a + b, 0) / cpu.length,
      maxCpuPercent: Math.max(...cpu),
      cpuTimeMs: latest.cpuTimeMs,
      currentRssBytes: latest.rssBytes,
      maxRssBytes: Math.max(...entry.rows.map((row) => row.rssBytes)),
      sampleCount: entry.rows.length,
    };
  });
  summaries.sort((a, b) => b.cpuTimeMs - a.cpuTimeMs || b.maxRssBytes - a.maxRssBytes);
  return {
    buckets: rows,
    summaries: summaries.slice(0, 20),
    retained: inWindow.length,
    incremental: from !== windowStart,
  };
}

let lastCpuTimes: { idle: number; total: number } | null = null;
function cpuUtilization(): number | null {
  const cpus = os.cpus();
  const idle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  const total = cpus.reduce(
    (sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0),
    0,
  );
  const previous = lastCpuTimes;
  lastCpuTimes = { idle, total };
  if (!previous || total === previous.total) return null;
  return Math.min(1, Math.max(0, 1 - (idle - previous.idle) / (total - previous.total)));
}

export function hostResources(storagePath: string) {
  let disk: { freeBytes: number; totalBytes: number } | null = null;
  try {
    const stats = statfsSync(storagePath);
    disk = { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
  } catch {}
  return {
    sampledAt: Date.now(),
    cpuUtilization: cpuUtilization(),
    cpuCount: os.cpus().length,
    availableMemoryBytes: os.freemem(),
    totalMemoryBytes: os.totalmem(),
    diskFreeBytes: disk?.freeBytes ?? null,
    diskTotalBytes: disk?.totalBytes ?? null,
    ...(disk ? { disks: [{ mount: "/", ...disk, isT3Storage: true }] } : {}),
  };
}

function powerSnapshot() {
  return {
    source: "unknown",
    idle: "unknown",
    idleSeconds: null,
    locked: "unknown",
    suspended: false,
    onBattery: "unknown",
    lowPowerMode: "unknown",
    thermalState: "unknown",
    stale: false,
    updatedAt: iso(Date.now()),
  };
}

function aggregate(rows: TreeRow[]) {
  const rss = rows.reduce((sum, row) => sum + row.rssBytes, 0);
  return {
    processCount: rows.length,
    currentCpuPercent: rows.reduce((sum, row) => sum + row.cpuPercent, 0),
    cpuTimeMs: rows.reduce((sum, row) => sum + row.cpuTimeMs, 0),
    currentRssBytes: rss,
    peakRssBytes: rss,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioReadBytesPerSecond: 0,
    ioWriteBytesPerSecond: 0,
    processStarts: 0,
    processExits: 0,
  };
}

function telemetryHealth(sampler: ProcessSampler, sample: Sample | undefined) {
  return {
    native: {
      status: sampler.lastError ? "degraded" : sample ? "healthy" : "starting",
      lastSampleAt: sample ? some(iso(sample.at)) : none,
      lastError: sampler.lastError ? some(sampler.lastError) : none,
    },
    desktop: { status: "unavailable", lastSampleAt: none, lastError: none },
    sidecarVersion: none,
    sidecarPid: none,
    restartCount: 0,
    collectionDurationMicros: 0,
    scannedProcessCount: sample?.rows.length ?? 0,
    retainedProcessCount: sample?.rows.length ?? 0,
    inaccessibleProcessCount: 0,
  };
}

const category = (row: TreeRow, rootPid: number) =>
  row.pid === rootPid ? "server" : "server-child";
const processName = (command: string) => command.split(/\s+/)[0]!.split("/").at(-1) || command;

function telemetrySnapshot(sampler: ProcessSampler, sample: Sample) {
  const peak = new Map<number, number>();
  for (const earlier of sampler.samples) {
    for (const row of earlier.rows) peak.set(row.pid, Math.max(peak.get(row.pid) ?? 0, row.rssBytes));
  }
  const firstSeen = (pid: number) => sampler.samples.find((s) => s.rows.some((r) => r.pid === pid))?.at;
  return {
    readAt: iso(sample.at),
    sampleIntervalMs: sampler.intervalMs,
    processes: sample.rows.map((row) => ({
      identity: { pid: row.pid, startTimeMs: row.startTimeMs },
      ppid: row.ppid,
      childPids: row.childPids,
      depth: row.depth,
      name: processName(row.command),
      command: row.command,
      status: row.status,
      category: category(row, sampler.rootPid),
      cpuPercent: row.cpuPercent,
      cpuTimeMs: row.cpuTimeMs,
      residentBytes: row.rssBytes,
      peakResidentBytes: Math.max(peak.get(row.pid) ?? 0, row.rssBytes),
      virtualBytes: row.vszBytes,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioReadBytesPerSecond: 0,
      ioWriteBytesPerSecond: 0,
      ioSemantics: "unavailable",
      runTimeMs: row.elapsedMs,
      firstSeenAt: iso(firstSeen(row.pid) ?? sample.at),
      lastSeenAt: iso(sample.at),
    })),
    groups: {
      backend: aggregate(sample.rows),
      electron: aggregate([]),
      monitor: aggregate([]),
      allT3: aggregate(sample.rows),
    },
    power: powerSnapshot(),
    speedLimitPercent: none,
    attribution: { readAt: iso(sample.at), entries: [] },
    health: telemetryHealth(sampler, sample),
  };
}

export function databaseStorage(dbPath: string) {
  const compactCommand = `sqlite3 ${JSON.stringify(dbPath)} 'VACUUM;'`;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const pragma = (name: string) =>
        Number(Object.values(db.query(`PRAGMA ${name}`).get() as object)[0] ?? 0);
      const pageSize = pragma("page_size");
      return {
        databaseBytes: statSync(dbPath).size,
        reclaimableBytes: pragma("freelist_count") * pageSize,
        incrementalVacuumEnabled: pragma("auto_vacuum") === 2,
        compactCommand,
        canReclaim: true,
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export interface DiagnosticsOptions {
  dbPath?: string;
  dataDir: string;
  sampler?: ProcessSampler;
}

export function diagnosticsHandlers(options: DiagnosticsOptions): PlainHandlers {
  const sampler = options.sampler ?? new ProcessSampler();
  const rootPid = sampler.rootPid;
  const storageListeners = new Set<() => void>();
  return {
    "server.getProcessDiagnostics": async () => {
      const sample = await sampler.latest();
      return {
        serverPid: rootPid,
        readAt: iso(sample.at),
        processCount: sample.rows.length,
        totalRssBytes: sample.rows.reduce((sum, row) => sum + row.rssBytes, 0),
        totalCpuPercent: sample.rows.reduce((sum, row) => sum + row.cpuPercent, 0),
        processes: sample.rows.map((row) => ({
          pid: row.pid,
          startTimeMs: row.startTimeMs,
          ppid: row.ppid,
          pgid: some(row.pgid),
          status: row.status,
          cpuPercent: row.cpuPercent,
          rssBytes: row.rssBytes,
          elapsed: row.elapsed,
          command: row.command,
          depth: row.depth,
          childPids: row.childPids,
        })),
        error: sampler.lastError ? some({ message: sampler.lastError }) : none,
      };
    },
    "server.getProcessResourceHistory": async (payload) => {
      await sampler.latest();
      const input = payload as WindowInput;
      const result = bucketize(sampler.samples, input);
      return {
        readAt: iso(Date.now()),
        windowMs: input.windowMs,
        bucketMs: input.bucketMs,
        sampleIntervalMs: sampler.intervalMs,
        retainedSampleCount: result.retained,
        totalCpuSecondsApprox: result.summaries.reduce((sum, s) => sum + s.cpuTimeMs / 1000, 0),
        buckets: result.buckets,
        topProcesses: result.summaries.map((s) => ({
          processKey: s.key,
          pid: s.latest.pid,
          ppid: s.latest.ppid,
          command: s.latest.command,
          depth: s.latest.depth,
          isServerRoot: s.latest.pid === rootPid,
          firstSeenAt: iso(s.first),
          lastSeenAt: iso(s.last),
          currentCpuPercent: s.currentCpuPercent,
          avgCpuPercent: s.avgCpuPercent,
          maxCpuPercent: s.maxCpuPercent,
          cpuSecondsApprox: s.cpuTimeMs / 1000,
          currentRssBytes: s.currentRssBytes,
          maxRssBytes: s.maxRssBytes,
          sampleCount: s.sampleCount,
        })),
        error: none,
        ...(result.incremental ? { incremental: true } : {}),
      };
    },
    "server.getResourceTelemetryHistory": async (payload) => {
      const latest = await sampler.latest();
      const input = payload as WindowInput;
      const result = bucketize(sampler.samples, input);
      return {
        readAt: iso(Date.now()),
        windowMs: input.windowMs,
        bucketMs: input.bucketMs,
        sampleIntervalMs: sampler.intervalMs,
        retainedSampleCount: result.retained,
        buckets: result.buckets.map((bucket) => ({ ...bucket, ioReadBytes: 0, ioWriteBytes: 0 })),
        topProcesses: result.summaries.map((s) => ({
          identity: { pid: s.latest.pid, startTimeMs: s.latest.startTimeMs },
          ppid: s.latest.ppid,
          depth: s.latest.depth,
          name: processName(s.latest.command),
          command: s.latest.command,
          category: category(s.latest, rootPid),
          firstSeenAt: iso(s.first),
          lastSeenAt: iso(s.last),
          currentCpuPercent: s.currentCpuPercent,
          avgCpuPercent: s.avgCpuPercent,
          maxCpuPercent: s.maxCpuPercent,
          cpuTimeMs: s.cpuTimeMs,
          currentRssBytes: s.currentRssBytes,
          peakRssBytes: s.maxRssBytes,
          ioReadBytes: 0,
          ioWriteBytes: 0,
          ioSemantics: "unavailable",
          sampleCount: s.sampleCount,
        })),
        health: telemetryHealth(sampler, latest),
        ...(result.incremental ? { incremental: true } : {}),
      };
    },
    "server.retryResourceTelemetry": async () => ({
      accepted: true,
      snapshot: telemetrySnapshot(sampler, await sampler.sampleNow()),
    }),
    subscribeResourceTelemetry: (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        void sampler.latest().then((sample) => {
          if (!signal.aborted) push(telemetrySnapshot(sampler, sample));
        });
        return sampler.subscribe((sample) => push(telemetrySnapshot(sampler, sample)));
      }),
    "server.getHostResources": async () => hostResources(options.dataDir),
    "server.signalProcess": async (payload) => {
      const { pid, startTimeMs, signal } = payload as {
        pid: number;
        startTimeMs: number;
        signal: "SIGINT" | "SIGKILL";
      };
      const sample = await sampler.sampleNow();
      const row = sample.rows.find((r) => r.pid === pid);
      const refuse = (message: string) => ({ pid, signal, signaled: false, message: some(message) });
      if (pid === rootPid) return refuse("The server can't signal itself.");
      // ps reports start times to the second; allow for rounding on either side.
      if (!row || Math.abs(row.startTimeMs - startTimeMs) > 2_000) {
        return refuse("That process is no longer one of the server's.");
      }
      try {
        process.kill(pid, signal);
        return { pid, signal, signaled: true, message: none };
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
    },
    "server.getTraceDiagnostics": async () => ({
      traceFilePath: join(options.dataDir, "server.trace.ndjson"),
      scannedFilePaths: [],
      readAt: iso(Date.now()),
      recordCount: 0,
      parseErrorCount: 0,
      firstSpanAt: none,
      lastSpanAt: none,
      failureCount: 0,
      interruptionCount: 0,
      slowSpanThresholdMs: 1000,
      slowSpanCount: 0,
      logLevelCounts: {},
      topSpansByCount: [],
      slowestSpans: [],
      commonFailures: [],
      latestFailures: [],
      latestWarningAndErrorLogs: [],
      partialFailure: none,
      error: some({
        kind: "trace-file-not-found",
        message: "OpenSeek doesn't record server traces yet.",
      }),
    }),
    "server.getDatabaseStorage": (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        const send = () => push(options.dbPath ? databaseStorage(options.dbPath) : null);
        send();
        storageListeners.add(send);
        return () => storageListeners.delete(send);
      }),
    // VACUUM rewrites the file without its free pages; it waits out other writers' busy time.
    "server.reclaimDatabaseSpace": async () => {
      if (!options.dbPath) throw new DatabaseReclaimError({ reason: "This server keeps no database." });
      try {
        const db = new Database(options.dbPath);
        try {
          db.exec("PRAGMA busy_timeout = 5000");
          db.exec("VACUUM");
        } finally {
          db.close();
        }
      } catch (error) {
        throw new DatabaseReclaimError({
          reason: `Could not compact the database: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      for (const listener of storageListeners) listener();
    },
  } as PlainHandlers;
}
