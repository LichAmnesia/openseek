// F-9: a batch with `ownedPaths` needs no freeze and no drain. Real git + real shell gates; only the worker is faked.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { snapshot } from "../src/fleet/api.ts";
import { runGate } from "../src/fleet/gate.ts";
import { type PipelineDef, jobOwnedPaths, validatePipeline } from "../src/fleet/pipeline.ts";
import { buildReport, parseSince } from "../src/fleet/report.ts";
import { gitSnapshots, lastBuildRef } from "../src/fleet/snapshot.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) spawnSync("rm", ["-rf", d]);
});

const g = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim();

function repo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fleet-owned-")));
  dirs.push(base);
  const dir = join(base, "main");
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "registry.txt"), "");
  g(dir, "add", ".");
  g(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "root");
  return { base, dir };
}

const put = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null);

function setup(jobs: string[], over: Partial<PipelineDef> = {}, gate = "test -f registry.txt") {
  const { base, dir } = repo();
  const p = pipeline({
    cwd: dir,
    seats: 5,
    jobs: jobs.map((id) => ({ id })),
    stages: [
      { id: "BUILD", prompt: "b" },
      {
        id: "INTEGRATE",
        prompt: "i",
        gate,
        fingerprint: "git rev-parse HEAD",
        retries: 0,
        batch: { min: 2, snapshot: true, snapshotDir: join(base, "snaps"), ownedPaths: ["tools/{{job.id}}", "test/{{job.id}}.txt"] },
      },
      { id: "QA", prompt: "q", role: "qa", repair: "BUILD" },
    ],
    ...over,
  });
  const h = harness(p, undefined, undefined, { runGate, snapshot: gitSnapshots });
  return { base, dir, h };
}

const finishBatch = (h: Harness, id: number) =>
  h.agents.updateRun(h.ledger.batch(id)?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "i" }) });
const events = (h: Harness, kind: string) => h.ledger.events("t", undefined, 500).filter((e) => e.kind === kind);

/** Jobs finish BUILD having written their complete files. */
async function finishBuild(h: Harness, dir: string, ids: string[], text = "done") {
  for (const id of ids) {
    put(dir, `tools/${id}/index.txt`, text);
    put(dir, `test/${id}.txt`, text);
    h.finish(id, {});
  }
  await h.tick();
}

describe("batch.ownedPaths (F-9)", () => {
  test("a slow unrelated writer neither delays the build nor reaches the snapshot; nothing is parked", async () => {
    const { base, dir, h } = setup(["a", "b", "z", "y"], { seats: 3 });
    await h.tick(); // a b z BUILD, y waits for a seat
    // z is mid-write, including a half-written test it already staged.
    put(dir, "tools/z/index.txt", "half wri");
    put(dir, "test/z.txt", "half wri");
    g(dir, "add", "test/z.txt");

    await finishBuild(h, dir, ["a", "b"]);
    const b = h.ledger.batches("t").at(-1);
    expect(b?.scoped).toBe(1);
    expect(b?.status).toBe("building"); // z and y still running: no drain
    expect(h.ledger.job("t", "z")?.status).toBe("running");
    expect(h.ledger.job("t", "y")?.status).toBe("running"); // new writers still start
    expect(events(h, "park")).toEqual([]);

    // The integrator's shared edit is taken from the work tree.
    put(dir, "registry.txt", "a\nb\n");
    finishBatch(h, b?.id ?? 0);
    await h.tick();

    const built = h.ledger.batch(b?.id ?? 0);
    expect(built?.status).toBe("qa");
    const snap = join(base, "snaps", `batch-${b?.id}`);
    expect(read(snap, "registry.txt")).toBe("a\nb\n");
    expect(read(snap, "tools/a/index.txt")).toBe("done");
    expect(read(snap, "test/b.txt")).toBe("done");
    expect(read(snap, "tools/z/index.txt")).toBeNull();
    expect(read(snap, "test/z.txt")).toBeNull();
    expect(g(dir, "rev-parse", lastBuildRef("t"))).toBe(built?.snapshot_commit ?? "");
    // The real index and z's files are untouched.
    expect(g(dir, "diff", "--cached", "--name-only")).toBe("test/z.txt");
    expect(read(dir, "tools/z/index.txt")).toBe("half wri");
    expect(events(h, "park")).toEqual([]);
  });

  test("a job stopped before the batch stage stays out, though nothing is writing there now", async () => {
    const { base, dir, h } = setup(["a", "b", "w"]);
    await h.tick();
    put(dir, "tools/w/index.txt", "half wri");
    h.finish("w", { status: "blocked", summary: "needs a human" });
    await finishBuild(h, dir, ["a", "b"]);
    expect(h.ledger.job("t", "w")?.status).toBe("held");
    const id = h.ledger.batches("t").at(-1)?.id ?? 0;
    finishBatch(h, id);
    await h.tick();
    expect(read(join(base, "snaps", `batch-${id}`), "tools/a/index.txt")).toBe("done");
    expect(read(join(base, "snaps", `batch-${id}`), "tools/w/index.txt")).toBeNull();
  });

  test("a job sent back to repair keeps its last built files in later snapshots, so the shared registry stays valid", async () => {
    const { base, dir, h } = setup(["a", "b", "c", "d"]);
    await h.tick();
    await finishBuild(h, dir, ["a", "b"], "v1");
    const first = h.ledger.batches("t").at(-1)?.id ?? 0;
    put(dir, "registry.txt", "a\nb\n");
    finishBatch(h, first);
    await h.tick();
    expect(h.ledger.job("t", "a")?.status).toBe("running"); // QA

    h.finish("a", { status: "failed", summary: "bad output" }); // back to BUILD
    await h.tick();
    expect(h.ledger.job("t", "a")?.stage_index).toBe(0);
    put(dir, "tools/a/index.txt", "half of the fix");

    await finishBuild(h, dir, ["c", "d"], "v1");
    const second = h.ledger.batches("t").at(-1);
    expect(second?.id).not.toBe(first);
    expect(second?.status).toBe("building");
    put(dir, "registry.txt", "a\nb\nc\nd\n");
    finishBatch(h, second?.id ?? 0);
    await h.tick();
    const snap = join(base, "snaps", `batch-${second?.id}`);
    expect(read(snap, "tools/a/index.txt")).toBe("v1"); // from the last good build, not the half-written fix
    expect(read(snap, "tools/c/index.txt")).toBe("v1");
    expect(read(snap, "registry.txt")).toBe("a\nb\nc\nd\n");
  });

  test("members of a failed batch have finished files: a later snapshot takes them, and the failed build is not a base", async () => {
    const { base, dir, h } = setup(["a", "b", "c", "d"], {}, "test ! -f tools/a/index.txt || test -f tools/c/index.txt");
    await h.tick();
    await finishBuild(h, dir, ["a", "b"]);
    const first = h.ledger.batches("t").at(-1)?.id ?? 0;
    finishBatch(h, first);
    await h.tick();
    expect(h.ledger.batch(first)?.status).toBe("failed");
    expect(h.ledger.job("t", "a")?.status).toBe("held");
    expect(g(dir, "rev-parse", "-q", "--verify", lastBuildRef("t"))).toBe("");

    await finishBuild(h, dir, ["c", "d"]);
    const second = h.ledger.batches("t").at(-1);
    finishBatch(h, second?.id ?? 0);
    await h.tick();
    expect(h.ledger.batch(second?.id ?? 0)?.status).toBe("qa");
    expect(read(join(base, "snaps", `batch-${second?.id}`), "tools/a/index.txt")).toBe("done");
  });

  test("cwd in a repo subdirectory: paths are relative to it", async () => {
    const { base, dir } = setup(["a"]);
    mkdirSync(join(dir, "app"));
    put(dir, "app/tools/z/x.txt", "half");
    put(dir, "app/tools/a/x.txt", "done");
    const info = await gitSnapshots.create({
      cwd: join(dir, "app"),
      dir: join(base, "snaps", "sub"),
      links: [],
      message: "m",
      scope: { exclude: ["tools/z"], baseRef: "refs/fleet/t/nope" },
    });
    expect(read(info.cwd, "tools/a/x.txt")).toBe("done");
    expect(read(info.cwd, "tools/z/x.txt")).toBeNull();
  });

  test("no freeze in status or report; a batch without ownedPaths still drains and parks", async () => {
    const { dir, h } = setup(["a", "b", "z"]);
    h.ledger.upsertDaemon({ pipeline: "t", pid: process.pid, started_at: h.clock, heartbeat_at: h.clock, paused: 0, pause_reason: null, pipeline_path: "/tmp/p.json", pipeline_rev: "r1", seats: 5 });
    h.ledger.event("t", null, "daemon-up", {}, h.clock);
    await h.tick();
    await finishBuild(h, dir, ["a", "b"]);
    expect(snapshot(h.ledger, "t", h.clock)?.batch?.frozen).toBe(false);
    h.clock += 60_000;
    expect(buildReport(h.ledger, "t", parseSince("24h"), h.clock)?.freeze_ms).toBe(0);

    const plain = setup(["a", "b", "z"], {
      stages: [
        { id: "BUILD", prompt: "b" },
        { id: "INTEGRATE", prompt: "i", batch: { min: 2, snapshot: true, snapshotDir: "/tmp/fleet-owned-plain" } },
        { id: "QA", prompt: "q", role: "qa" },
      ],
    });
    await plain.h.tick();
    await finishBuild(plain.h, plain.dir, ["a", "b"]);
    expect(plain.h.ledger.batches("t").at(-1)?.status).toBe("draining"); // z is still writing
    expect(snapshot(plain.h.ledger, "t", plain.h.clock)?.batch?.frozen).toBe(true);
  });
});

describe("ownedPaths validation", () => {
  const def = (batch: object, jobs: object[] = [{ id: "a", slug: "x" }, { id: "b", slug: "y" }]) => ({
    name: "ok",
    cwd: "/tmp",
    stages: [{ id: "s", prompt: "p", batch }],
    jobs,
  });
  const v = (d: object) => validatePipeline(d as never, "/");

  test("rejected when the load can tell", () => {
    expect(() => v(def({ ownedPaths: ["t/{{job.slug}}"] }))).toThrow(/needs batch.snapshot/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["shared/registry.js"] }))).toThrow(/must use \{\{job/);
    expect(() => v(def({ snapshot: true, ownedPaths: [] }))).toThrow(/non-empty/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["t/{{job.slug}}"] }, [{ id: "a" }]))).toThrow(/job a has no slug/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["../{{job.slug}}"] }))).toThrow(/inside cwd/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["t/{{job.slug}}"] }, [{ id: "a", slug: "x" }, { id: "b", slug: "x" }]))).toThrow(/both own/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["t/{{job.slug}}"] }, [{ id: "a", slug: "x" }, { id: "b", slug: "x/y" }]))).toThrow(/both own/);
    expect(() => v(def({ snapshot: true, ownedPaths: ["t/{{job.slug}}"] }))).not.toThrow();
  });

  test("rendered paths are normalized", () => {
    expect(jobOwnedPaths(["./t/{{job.id}}/", "u/{{job.id}}.js"], { id: "a" })).toEqual(["t/a", "u/a.js"]);
  });
});
