// C6 — Herdr pane-state reporting. Fake env + fake spawner; no real herdr.

import { beforeEach, expect, test } from "bun:test";
import {
  _resetHerdrSeqForTests,
  createHerdrReporter,
  type HerdrChild,
  type HerdrSpawnFn,
  nextHerdrSeq,
} from "../src/herdr-report.ts";

const ENV = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "pane-7",
  HERDR_BIN_PATH: "/opt/herdr/bin/herdr",
  HERDR_SOCKET_PATH: "/tmp/herdr.sock",
};

interface FakeCall {
  cmd: string[];
  finish: () => void;
  killed: boolean;
}

/** Spawner whose children stay alive until `finish()` (or auto-finish). */
function fakeSpawner(auto = true): { spawn: HerdrSpawnFn; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const spawn: HerdrSpawnFn = (cmd) => {
    let finish = () => {};
    const exited = new Promise<number>((resolve) => {
      finish = () => resolve(0);
    });
    const call: FakeCall = { cmd, finish, killed: false };
    calls.push(call);
    if (auto) finish();
    const child: HerdrChild = {
      exited,
      kill() {
        call.killed = true;
      },
    };
    return child;
  };
  return { spawn, calls };
}

const seqOf = (cmd: string[]): number => Number(cmd[cmd.indexOf("--seq") + 1]);
const stateOf = (cmd: string[]): string | undefined => {
  const i = cmd.indexOf("--state");
  return i >= 0 ? cmd[i + 1] : undefined;
};

beforeEach(() => _resetHerdrSeqForTests());

test("working → blocked → working → idle produces correct argv with increasing seq", async () => {
  const { spawn, calls } = fakeSpawner();
  const r = createHerdrReporter(ENV, spawn);
  expect(r.enabled).toBe(true);
  r.working();
  await r.drain();
  r.blocked("approve tool: bash");
  await r.drain();
  r.working();
  await r.drain();
  r.idle();
  await r.drain();

  expect(calls.map((c) => stateOf(c.cmd))).toEqual(["working", "blocked", "working", "idle"]);
  const base = ["/opt/herdr/bin/herdr", "pane", "report-agent", "pane-7"];
  const ident = ["--source", "openseek", "--agent", "openseek"];
  expect(calls[0]?.cmd.slice(0, -2)).toEqual([...base, ...ident, "--state", "working"]);
  expect(calls[1]?.cmd.slice(0, -2)).toEqual([
    ...base,
    ...ident,
    "--state",
    "blocked",
    "--message",
    "approve tool: bash",
  ]);
  expect(calls[3]?.cmd.slice(0, -2)).toEqual([...base, ...ident, "--state", "idle"]);
  for (const c of calls) expect(c.cmd.at(-2)).toBe("--seq");
  const seqs = calls.map((c) => seqOf(c.cmd));
  for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1] ?? 0);
  // --source must not use Herdr's reserved prefix.
  expect(calls.every((c) => !c.cmd[c.cmd.indexOf("--source") + 1]?.startsWith("herdr:"))).toBe(
    true,
  );
});

test("no herdr env → zero spawns", async () => {
  const cases: Record<string, string | undefined>[] = [
    {},
    { ...ENV, HERDR_ENV: "0" },
    { ...ENV, HERDR_PANE_ID: undefined },
    { ...ENV, HERDR_BIN_PATH: "" },
  ];
  for (const env of cases) {
    const { spawn, calls } = fakeSpawner();
    const r = createHerdrReporter(env, spawn);
    expect(r.enabled).toBe(false);
    r.idle();
    r.working();
    r.blocked("approve tool: x");
    await r.release();
    await r.drain();
    expect(calls).toHaveLength(0);
  }
});

test("while a report is in flight only the newest pending report is sent", async () => {
  const { spawn, calls } = fakeSpawner(false);
  const r = createHerdrReporter(ENV, spawn);
  r.working(); // in flight
  r.blocked("approve tool: write"); // pending, then superseded
  r.working(); // pending, then superseded
  r.idle(); // newest pending
  expect(calls).toHaveLength(1);
  calls[0]?.finish();
  await Bun.sleep(0);
  expect(calls).toHaveLength(2);
  expect(stateOf(calls[1]?.cmd ?? [])).toBe("idle");
  calls[1]?.finish();
  await r.drain();
  expect(calls).toHaveLength(2);
  expect(seqOf(calls[1]?.cmd ?? [])).toBeGreaterThan(seqOf(calls[0]?.cmd ?? []));
});

test("identical consecutive states are not re-sent", async () => {
  const { spawn, calls } = fakeSpawner();
  const r = createHerdrReporter(ENV, spawn);
  r.idle();
  await r.drain();
  r.idle();
  await r.drain();
  expect(calls).toHaveLength(1);
});

test("release sends release-agent with a higher seq and silences later reports", async () => {
  const { spawn, calls } = fakeSpawner();
  const r = createHerdrReporter(ENV, spawn);
  r.working();
  await r.drain();
  await r.release();
  r.idle();
  await r.release();
  await r.drain();
  expect(calls).toHaveLength(2);
  const rel = calls[1]?.cmd ?? [];
  expect(rel.slice(0, -2)).toEqual([
    "/opt/herdr/bin/herdr",
    "pane",
    "release-agent",
    "pane-7",
    "--source",
    "openseek",
    "--agent",
    "openseek",
  ]);
  expect(seqOf(rel)).toBeGreaterThan(seqOf(calls[0]?.cmd ?? []));
});

test("release drops a pending report instead of sending it", async () => {
  const { spawn, calls } = fakeSpawner(false);
  const r = createHerdrReporter(ENV, spawn);
  r.working(); // in flight
  r.idle(); // pending
  const released = r.release();
  for (const c of calls) c.finish();
  await released;
  await r.drain();
  expect(calls.map((c) => c.cmd[2])).toEqual(["report-agent", "release-agent"]);
});

test("hung report is killed after the timeout and never rejects", async () => {
  const { spawn, calls } = fakeSpawner(false);
  const r = createHerdrReporter(ENV, spawn, { timeoutMs: 10 });
  r.working();
  await r.drain();
  expect(calls[0]?.killed).toBe(true);
});

test("spawn throwing (missing binary) is swallowed", async () => {
  const r = createHerdrReporter(ENV, () => {
    throw new Error("ENOENT");
  });
  r.working();
  await r.drain();
  await r.release();
});

test("seq is ms×1000-based and strictly increasing even when the clock stalls or goes back", () => {
  const a = nextHerdrSeq(() => 1_700_000_000_000);
  const b = nextHerdrSeq(() => 1_700_000_000_000);
  const c = nextHerdrSeq(() => 1_600_000_000_000);
  expect(a).toBe(1_700_000_000_000_000);
  expect(b).toBe(a + 1);
  expect(c).toBe(a + 2);
  expect(nextHerdrSeq(() => 1_700_000_000_001)).toBe(1_700_000_000_001_000);
});
