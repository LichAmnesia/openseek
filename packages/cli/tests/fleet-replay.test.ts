// `fleet replay`: a gate on the before/after files labels work done outside Fleet, with no model call.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { parseReplayJobs, type ReplayJob, runReplay, verdictOf } from "../src/fleet/replay.ts";
import { runReplayCommand } from "../src/fleet/replay-cli.ts";

function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

let root: string;
let repo: string;
let base: string;
let ledger: FleetLedger;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "replay-test-"));
  repo = join(root, "repo");
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "value.txt"), "broken\n");
  writeFileSync(join(repo, "untouched.txt"), "from base\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "base");
  base = sh(repo, "rev-parse", "HEAD");
  ledger = new FleetLedger(":memory:");
});

afterEach(() => {
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

const GATE = "grep -qx fixed value.txt";
const job = (
  id: string,
  before: string | null,
  after: string | null,
  extra: Partial<ReplayJob> = {},
): ReplayJob => ({
  id,
  repo,
  base,
  gate: GATE,
  files: [{ path: "value.txt", before, after }],
  source: { kind: "test", id },
  ...extra,
});

describe("verdicts", () => {
  test("the four gate outcomes and their order", async () => {
    const out = await runReplay(
      ledger,
      [
        job("fix", "broken\n", "fixed\n"),
        job("keep", "fixed\n", "fixed\n"),
        job("break", "fixed\n", "broken\n"),
        job("none", "broken\n", "still broken\n"),
      ],
      { pipeline: "p", concurrency: 2, workRoot: join(root, "work") },
    );
    const by = Object.fromEntries(out.map((o) => [o.id, o.verdict]));
    expect(by).toEqual({
      fix: "fixed",
      keep: "kept_passing",
      break: "regressed",
      none: "still_failing",
    });
    expect(out.find((o) => o.id === "break")?.reason).toBe("gate passes before, exits 1 after");
  });

  test("a gate that cannot run is infra, not a failure of the work", () => {
    const ok = { ok: true, code: 0, output: "", timedOut: false };
    expect(verdictOf({ ok: false, code: 127, output: "", timedOut: false }, ok).verdict).toBe(
      "infra_error",
    );
    expect(verdictOf(ok, { ok: false, code: 126, output: "", timedOut: false }).verdict).toBe(
      "infra_error",
    );
    expect(verdictOf(ok, { ok: false, code: null, output: "", timedOut: true }).reason).toBe(
      "gate passes before, times out after",
    );
  });

  test("new and deleted files are written as absent on the right side; untouched files come from the base", async () => {
    const gate = "test -f new.txt && test ! -f value.txt && grep -qx 'from base' untouched.txt";
    const j: ReplayJob = {
      id: "nd",
      repo,
      base,
      gate,
      files: [
        { path: "new.txt", before: null, after: "hi\n" },
        { path: "value.txt", before: "broken\n", after: null },
      ],
    };
    const [o] = await runReplay(ledger, [j], {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    expect(o?.verdict).toBe("fixed");
  });

  test("infra: unknown base, failing setup, missing repo; gate never runs", async () => {
    const out = await runReplay(
      ledger,
      [
        job("nobase", "a", "b", { base: "0".repeat(40) }),
        job("setup", "broken\n", "fixed\n", { setup_cmd: "exit 3" }),
        job("norepo", "a", "b", { repo: join(root, "missing") }),
      ],
      { pipeline: "p", concurrency: 1, workRoot: join(root, "work") },
    );
    for (const o of out) expect(o.verdict).toBe("infra_error");
    expect(out.find((o) => o.id === "setup")?.reason).toStartWith("setup exited 3");
    expect(out.every((o) => o.before === null && o.after === null)).toBe(true);
  });

  test("setup runs once in the gate cwd before the before-side gate", async () => {
    const j = job("setup-ok", "broken\n", "fixed\n", {
      setup_cmd: "echo ready > .setup",
      gate: `test -f .setup && ${GATE}`,
    });
    const [o] = await runReplay(ledger, [j], {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    expect(o?.verdict).toBe("fixed");
  });

  test("timeouts fail the side and are reported as such", async () => {
    const [o] = await runReplay(
      ledger,
      [job("slow", "broken\n", "fixed\n", { gate: "sleep 5", timeout_s: 0.2 })],
      { pipeline: "p", concurrency: 1, workRoot: join(root, "work") },
    );
    expect(o?.verdict).toBe("still_failing");
    expect(o?.after?.timed_out).toBe(true);
  });
});

describe("ledger and cleanup", () => {
  test("a job, a stage run per side and a replay-verdict event; worktrees removed; the repo is untouched", async () => {
    await runReplay(ledger, [job("fix", "broken\n", "fixed\n")], {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    const row = ledger.job("p", "fix");
    expect(row?.status).toBe("done");
    expect(row?.last_summary).toBe("fixed: gate fails before, passes after");
    expect(JSON.parse(row?.vars_json ?? "{}").files).toEqual(["value.txt"]);
    const runs = ledger.stageRuns("p", "fix");
    expect(runs.map((r) => [r.stage, r.status])).toEqual([
      ["gate-before", "gate_failed"],
      ["gate-after", "passed"],
    ]);
    const ev = ledger.events("p", "fix").find((e) => e.kind === "replay-verdict");
    expect(JSON.parse(ev?.data_json ?? "{}")).toMatchObject({
      verdict: "fixed",
      source: { kind: "test", id: "fix" },
    });
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(readFileSync(join(repo, "value.txt"), "utf8")).toBe("broken\n");
    expect(sh(repo, "status", "--porcelain")).toBe("");
  });

  test("infra jobs are failed in the ledger, with the reason on the stage runs", async () => {
    await runReplay(ledger, [job("nobase", "a", "b", { base: "0".repeat(40) })], {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    expect(ledger.job("p", "nobase")?.status).toBe("failed");
    expect(
      ledger
        .stageRuns("p", "nobase")
        .every((r) => r.status === "failed" && (r.gate_output ?? "").startsWith("worktree at")),
    ).toBe(true);
  });

  test("a re-run skips jobs already in the ledger; --force replays them from scratch", async () => {
    const jobs = [job("a", "broken\n", "fixed\n"), job("b", "fixed\n", "fixed\n")];
    await runReplay(ledger, jobs.slice(0, 1), {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    const second = await runReplay(ledger, jobs, {
      pipeline: "p",
      concurrency: 1,
      workRoot: join(root, "work"),
    });
    expect(second.map((o) => o.id)).toEqual(["b"]);
    const forced = await runReplay(ledger, jobs, {
      pipeline: "p",
      concurrency: 1,
      force: true,
      workRoot: join(root, "work"),
    });
    expect(forced).toHaveLength(2);
    expect(ledger.stageRuns("p", "a")).toHaveLength(2);
  });

  test("--limit caps how many jobs run", async () => {
    const out = await runReplay(
      ledger,
      [job("a", "x", "fixed\n"), job("b", "x", "fixed\n"), job("c", "x", "fixed\n")],
      { pipeline: "p", concurrency: 1, limit: 2, workRoot: join(root, "work") },
    );
    expect(out).toHaveLength(2);
    expect(ledger.job("p", "c")).toBeNull();
  });
});

describe("jobs file", () => {
  const line = (j: unknown) => JSON.stringify(j);
  const good = {
    id: "a",
    repo: "/r",
    base: "abc",
    gate: "true",
    files: [{ path: "x", before: null, after: "y" }],
  };

  test("accepts good lines and blank lines", () => {
    expect(parseReplayJobs(`${line(good)}\n\n`)).toEqual({ jobs: [good as ReplayJob] });
  });

  test.each([
    [{ ...good, files: [{ path: "../x", before: null, after: "y" }] }, "must stay inside the repo"],
    [
      { ...good, files: [{ path: "/etc/x", before: null, after: "y" }] },
      "must stay inside the repo",
    ],
    [
      { ...good, files: [{ path: ".git/hooks/pre-commit", before: null, after: "y" }] },
      "must stay inside the repo",
    ],
    [{ ...good, files: [] }, "files must be a non-empty array"],
    [{ ...good, gate: "" }, "gate must be a non-empty string"],
    [{ ...good, cwd_rel: "../up" }, "cwd_rel must stay inside the repo"],
    [
      { ...good, files: [{ path: "x", before: 1, after: "y" }] },
      "before/after must be a string or null",
    ],
    [{ ...good, timeout_s: 0 }, "timeout_s must be a positive number"],
  ])("rejects %j", (j, msg) => {
    const r = parseReplayJobs(line(j));
    expect("error" in r && r.error).toContain(msg);
  });

  test("rejects duplicate ids and non-JSON lines, naming the line", () => {
    expect(parseReplayJobs(`${line(good)}\n${line(good)}`)).toEqual({
      error: "line 2: duplicate id a",
    });
    expect(parseReplayJobs("{oops")).toEqual({ error: "line 1: not JSON" });
  });
});

describe("CLI", () => {
  test("usage errors exit 2 before anything runs", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await runReplayCommand(ledger, {
          jobsFile: undefined,
          pipeline: "p",
          concurrency: undefined,
          limit: undefined,
          workDir: undefined,
          output: undefined,
          force: false,
        }),
      ).toBe(2);
      expect(
        await runReplayCommand(ledger, {
          jobsFile: "x",
          pipeline: "p",
          concurrency: "0",
          limit: undefined,
          workDir: undefined,
          output: undefined,
          force: false,
        }),
      ).toBe(2);
      expect(
        await runReplayCommand(ledger, {
          jobsFile: join(root, "nope.jsonl"),
          pipeline: "p",
          concurrency: undefined,
          limit: undefined,
          workDir: undefined,
          output: undefined,
          force: false,
        }),
      ).toBe(2);
    } finally {
      err.mockRestore();
    }
  });

  test("writes one verdict line per job, without gate output, and a summary", async () => {
    const jobsFile = join(root, "jobs.jsonl");
    writeFileSync(
      jobsFile,
      [job("a", "broken\n", "fixed\n"), job("b", "fixed\n", "broken\n")]
        .map((j) => JSON.stringify(j))
        .join("\n"),
    );
    const out = join(root, "out", "verdicts.jsonl");
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((s: string) => void logs.push(s));
    try {
      expect(
        await runReplayCommand(ledger, {
          jobsFile,
          pipeline: "p",
          concurrency: "1",
          limit: undefined,
          workDir: join(root, "work"),
          output: out,
          force: false,
        }),
      ).toBe(0);
    } finally {
      log.mockRestore();
    }
    const rows = readFileSync(out, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.id, r.verdict])).toEqual([
      ["a", "fixed"],
      ["b", "regressed"],
    ]);
    expect(rows[0]).not.toHaveProperty("output");
    expect(logs.at(-1)).toContain("replayed 2, skipped 0");
    expect(existsSync(join(root, "work"))).toBe(true);
  });
});
