import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import {
  bucketize,
  descendantsOf,
  diagnosticsHandlers,
  parseClock,
  parsePs,
  ProcessSampler,
} from "../../src/rpc/handlers/diagnostics.ts";
import { rpc } from "./harness.ts";

const PS = [
  "  100     1   100 Ss    1.5  20480 400000   0:01.50 01:02:03 /usr/bin/server --port 1",
  "  200   100   100 S     0.5  10240 300000   0:00.25    00:10 /bin/zsh -l",
  "  300   200   100 R+   50.0  40960 500000   1:00.00    00:05 node build.js",
  "  400     1   400 S     9.0   1024  10000   0:00.00    00:01 unrelated",
].join("\n");

describe("process parsing", () => {
  test("clock formats", () => {
    expect(parseClock("01:02:03")).toBe(3_723_000);
    expect(parseClock("2-00:00:01")).toBe(172_801_000);
    expect(parseClock("0:01.50")).toBe(1_500);
    expect(parseClock("00:10")).toBe(10_000);
  });

  test("descendants of the root only, depth-first", () => {
    const tree = descendantsOf(parsePs(PS), 100, 1_000_000_000);
    expect(tree.map((row) => [row.pid, row.depth])).toEqual([[100, 0], [200, 1], [300, 2]]);
    expect(tree[0]!.childPids).toEqual([200]);
    expect(tree[2]!.rssBytes).toBe(40960 * 1024);
    expect(tree[2]!.command).toBe("node build.js");
  });

  test("buckets and incremental reads", () => {
    const rows = descendantsOf(parsePs(PS), 100, 0);
    const samples = [0, 5_000, 10_000, 15_000].map((at) => ({ at: 100_000 + at, rows }));
    const full = bucketize(samples, { windowMs: 60_000, bucketMs: 10_000 }, 120_000);
    expect(full.buckets.length).toBe(2);
    expect(full.buckets[0]!.maxProcessCount).toBe(3);
    expect(full.summaries[0]!.latest.pid).toBe(300);
    const tail = bucketize(samples, { windowMs: 60_000, bucketMs: 10_000, sinceTimestamp: 112_000 }, 120_000);
    expect(tail.incremental).toBe(true);
    expect(tail.buckets.length).toBe(1);
  });
});

const dir = mkdtempSync(join(tmpdir(), "diag-"));
const dbPath = join(dir, "x.sqlite");
new Database(dbPath).run("create table t (x)");
const sampler = new ProcessSampler(100, async () => parsePs(PS), 60_000);
const info = { environmentId: "env-diag", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: diagnosticsHandlers({ dbPath, dataDir: dir, sampler }),
});
const call = rpc(server.port!);
afterAll(() => {
  sampler.stop();
  server.stop(true);
});
const first = (method: string, payload: unknown = {}) =>
  call.value((c) => c(method, payload).pipe(Stream.take(1), Stream.runCollect, Effect.map((a) => Array.from(a as Iterable<unknown>)[0])));

describe("diagnostics answers decode as upstream schemas", () => {
  test("process diagnostics and history", async () => {
    const result: any = await call.value((c) => c("server.getProcessDiagnostics", {}));
    expect(result.processCount).toBe(3);
    expect(result.serverPid).toBe(100);
    const history: any = await call.value((c) =>
      c("server.getProcessResourceHistory", { windowMs: 600_000, bucketMs: 60_000 }),
    );
    expect(history.topProcesses.length).toBe(3);
    const telemetry: any = await call.value((c) =>
      c("server.getResourceTelemetryHistory", { windowMs: 600_000, bucketMs: 60_000 }),
    );
    expect(telemetry.buckets.length).toBeGreaterThan(0);
    const snapshot: any = await first("subscribeResourceTelemetry");
    expect(snapshot.groups.backend.processCount).toBe(3);
  });

  test("host, trace and storage", async () => {
    const host: any = await call.value((c) => c("server.getHostResources", {}));
    expect(host.totalMemoryBytes).toBeGreaterThan(0);
    const trace: any = await call.value((c) => c("server.getTraceDiagnostics", {}));
    expect(trace.recordCount).toBe(0);
    const storage: any = await first("server.getDatabaseStorage");
    expect(storage.databaseBytes).toBeGreaterThan(0);
    expect(storage.canReclaim).toBe(true);
    await call.value((c) => c("server.reclaimDatabaseSpace", {}));
    const after: any = await first("server.getDatabaseStorage");
    expect(after.reclaimableBytes).toBe(0);
  });

  test("signals only the server's descendants, never itself or strangers", async () => {
    const self: any = await call.value((c) => c("server.signalProcess", { pid: 100, startTimeMs: 0, signal: "SIGINT" }));
    expect(self.signaled).toBe(false);
    const stranger: any = await call.value((c) => c("server.signalProcess", { pid: 400, startTimeMs: 0, signal: "SIGKILL" }));
    expect(stranger.signaled).toBe(false);
  });
});
