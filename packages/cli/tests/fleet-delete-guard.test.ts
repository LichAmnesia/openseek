import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupSnapshot } from "../src/fleet/backup.ts";
import { checkDeletes, deleteBaseline, deleteState, parseDeleted } from "../src/fleet/delete-guard.ts";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { type Harness, harness, pipeline } from "./fleet-harness.ts";

const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).stdout.trim();

/** A repo with `n` committed files f0.txt … */
function repo(n = 60): string {
  const dir = mkdtempSync(join(tmpdir(), "fleet-del-"));
  g(dir, "init", "-q", "-b", "main");
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `f${i}.txt`), `${i}\n`);
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "seed");
  return dir;
}

/** Delete files the way a no-delete bypass would: an interpreter with a computed path, no `rm` in sight. */
function obfuscatedDelete(dir: string, from: number, to: number): void {
  spawnSync("python3", ["-I", "-c", `import os\nfor i in range(${from},${to}): getattr(os,'un'+'link')('f%d.txt'%i)`], { cwd: dir });
}

const job = (h: Harness, id: string) => h.ledger.job("t", id);
const stages = [{ id: "build", prompt: "b", gate: "g" }, { id: "next", prompt: "n" }];

describe("deleted-files guard (S-2)", () => {
  test("50 obfuscated deletions hold uncertain with the list before the gate; backupRef restores them", async () => {
    const dir = repo();
    await backupSnapshot(dir, "refs/heads/fleet-backup", "before");
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages, backupRef: "refs/heads/fleet-backup" }));
    await h.tick();
    obfuscatedDelete(dir, 0, 50);
    h.finish("a", { summary: "cleaned up" });
    await h.tick();
    const j = job(h, "a");
    expect(j?.status).toBe("held");
    expect(j?.hold_kind).toBe("uncertain");
    expect(j?.hold_reason).toContain("50 tracked file(s) deleted");
    expect(j?.hold_reason).toContain("f49.txt");
    expect(j?.hold_reason).toContain("git checkout refs/heads/fleet-backup -- <path>");
    expect(h.gates).toEqual([]); // before the gate
    expect(h.holds).toContain("a:uncertain");
    expect(h.ledger.events("t", "a").some((e) => e.kind === "delete-guard")).toBe(true);
    expect(h.ledger.stageRuns("t", "a")[0]?.ended_at).not.toBe(null); // no seat time while held
    g(dir, "checkout", "refs/heads/fleet-backup", "--", "f7.txt");
    expect(readFileSync(join(dir, "f7.txt"), "utf8")).toBe("7\n");
  });

  test("resume keeps the deletions and proceeds with the same run to its gate, no new worker", async () => {
    const dir = repo();
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages }));
    await h.tick();
    obfuscatedDelete(dir, 0, 30);
    h.finish("a", { summary: "pruned" });
    await h.tick();
    expect(job(h, "a")?.status).toBe("held");
    h.ledger.addAction("t", "resume", "a", "planned cleanup");
    await h.tick();
    expect(h.gates).toEqual(["g"]);
    expect(job(h, "a")?.stage_index).toBe(1);
    expect(job(h, "a")?.last_summary).toBe("pruned");
    expect(h.launched.length + h.continued.length).toBe(2); // build, then next: no re-run of build
    expect(h.ledger.stageRuns("t", "a").map((r) => r.status)).toEqual(["blocked", "passed", "dispatched"]);
  });

  test("accept advances; the next run's baseline includes them, so they are not counted twice", async () => {
    const dir = repo();
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages }));
    await h.tick();
    obfuscatedDelete(dir, 0, 30);
    h.finish("a", {});
    await h.tick();
    h.ledger.addAction("t", "accept", "a", "ok");
    await h.tick();
    expect(job(h, "a")?.stage_index).toBe(1);
    expect(job(h, "a")?.status).toBe("running");
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.status).toBe("done");
  });

  test("the limit is exclusive, per pipeline, and 0 turns the guard off", async () => {
    const at = async (maxDeletes: number | undefined, deletes: number) => {
      const dir = repo();
      const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages, ...(maxDeletes === undefined ? {} : { maxDeletes }) }));
      await h.tick();
      obfuscatedDelete(dir, 0, deletes);
      h.finish("a", {});
      await h.tick();
      return job(h, "a")?.status;
    };
    expect(await at(undefined, 20)).toBe("running");
    expect(await at(undefined, 21)).toBe("held");
    expect(await at(5, 6)).toBe("held");
    expect(await at(0, 50)).toBe("running");
    expect(() => validatePipeline({ name: "ok", cwd: "/", jobs: [], stages: [{ id: "s", prompt: "p" }], maxDeletes: -1 }, "/")).toThrow(/maxDeletes/);
  });

  test("a failed run is held too: otherwise its retry would baseline the deletions away", async () => {
    const dir = repo();
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages }));
    await h.tick();
    obfuscatedDelete(dir, 0, 30);
    h.agents.updateRun(h.run("a"), { status: "failed", error: "other: tool crashed" });
    await h.tick();
    expect(job(h, "a")?.hold_kind).toBe("uncertain");
    expect(job(h, "a")?.attempts).toBe(0);
    // Resume applies the run's real outcome: a failed run retries.
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    expect(job(h, "a")?.attempts).toBe(1);
    expect(h.launched.length).toBe(2);
  });

  test("two seats in one worktree: both are held and each names the other; earlier deletions are not attributed", async () => {
    const dir = repo();
    obfuscatedDelete(dir, 50, 55); // already gone before anyone started
    const h = harness(pipeline({ cwd: dir, seats: 2, jobs: [{ id: "a" }, { id: "b" }], stages }));
    await h.tick();
    obfuscatedDelete(dir, 0, 30); // by one of them, git cannot say which
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.hold_kind).toBe("uncertain");
    expect(job(h, "a")?.hold_reason).toContain("30 tracked file(s)");
    expect(job(h, "a")?.hold_reason).toContain("b/build");
    expect(job(h, "a")?.hold_reason).not.toContain("f52.txt");
    h.finish("b", {});
    await h.tick();
    expect(job(h, "b")?.hold_kind).toBe("uncertain");
    expect(job(h, "b")?.hold_reason).toContain("a/build");
  });

  test("a run started after another's deletions is not blamed for them", async () => {
    const dir = repo();
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }, { id: "b" }], stages: [{ id: "s", prompt: "s" }] }));
    await h.tick();
    obfuscatedDelete(dir, 0, 30);
    h.finish("a", {});
    await h.tick();
    h.ledger.addAction("t", "accept", "a", "ok");
    await h.tick();
    expect(job(h, "b")?.status).toBe("running");
    h.finish("b", {});
    await h.tick();
    expect(job(h, "b")?.status).toBe("done");
  });

  test("the integrator is guarded too: the whole batch holds uncertain, resume rebuilds", async () => {
    const dir = repo();
    const h = harness(pipeline({ cwd: dir, seats: 2, jobs: [{ id: "a" }, { id: "b" }], stages: [{ id: "E", prompt: "e" }, { id: "I", prompt: "i", batch: { min: 2 }, gate: "g" }, { id: "QA", prompt: "q", role: "qa" }] }));
    await h.tick();
    h.finish("a", {});
    h.finish("b", {});
    await h.tick();
    const b = h.ledger.activeBatch("t");
    expect(b?.status).toBe("building");
    obfuscatedDelete(dir, 0, 30);
    h.agents.updateRun(b?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "s" }) });
    await h.tick();
    expect(h.gates).toEqual([]);
    expect(job(h, "a")?.hold_kind).toBe("uncertain");
    expect(job(h, "a")?.hold_reason).toContain("30 tracked file(s)");
    h.ledger.addAction("t", "resume", "a", null);
    h.ledger.addAction("t", "resume", "b", null);
    await h.tick();
    expect(h.ledger.activeBatch("t")?.status).toBe("building");
    expect(h.ledger.activeBatch("t")?.id).not.toBe(b?.id);
  });

  test("the hold keeps its guidance even when the list overflows the reason limit", async () => {
    const dir = repo(1);
    const long = "d".repeat(150);
    mkdirSync(join(dir, long));
    for (let i = 0; i < 120; i++) writeFileSync(join(dir, long, `file-${i}.txt`), "x");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "many");
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages }));
    await h.tick();
    spawnSync("python3", ["-I", "-c", `import os\nfor f in os.listdir('${long}'): getattr(os,'un'+'link')('${long}/'+f)`], { cwd: dir });
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.hold_reason?.length).toBe(8000);
    expect(job(h, "a")?.hold_reason).toContain("accept = keep");
    expect(job(h, "a")?.hold_reason).toContain("120 tracked file(s)");
    // Still recognized as this hold, so resume proceeds.
    h.ledger.addAction("t", "resume", "a", null);
    await h.tick();
    expect(job(h, "a")?.stage_index).toBe(1);
  });

  test("not a git repo: no baseline, no check, no crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-nogit-"));
    expect(deleteState(dir)).toBe(null);
    expect(deleteState(join(dir, "missing"))).toBe(null);
    expect(deleteBaseline(dir, undefined)).toBe(null);
    expect(checkDeletes(null, dir, undefined)).toBe(null);
    // The repo disappearing between dispatch and finish skips the check as well.
    expect(checkDeletes(JSON.stringify({ head: null, deleted: [] }), dir, 1)).toBe(null);
    const h = harness(pipeline({ cwd: dir, seats: 1, jobs: [{ id: "a" }], stages }));
    await h.tick();
    expect(h.ledger.stageRuns("t", "a")[0]?.delete_base_json).toBe(null);
    h.finish("a", {});
    await h.tick();
    expect(job(h, "a")?.stage_index).toBe(1);
  });

  test("status forms: staged and unstaged count, committed deletions count, restored ones and other dirs do not", () => {
    expect(parseDeleted(" D a b.txt\0D  c\0 M d\0?? e\0AD f\0")).toEqual(["a b.txt", "c", "f"]);
    const dir = repo(40);
    mkdirSync(join(dir, "sub"));
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, "sub", `s${i}`), "x");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "sub");
    const base = deleteBaseline(dir, 3);
    g(dir, "rm", "-q", "f0.txt", "f1.txt"); // staged
    g(dir, "commit", "-q", "-m", "drop"); // committed
    obfuscatedDelete(dir, 2, 4); // unstaged
    const v = checkDeletes(base, dir, 3);
    expect(v?.files).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt"]);
    g(dir, "checkout", "--", "f2.txt");
    expect(existsSync(join(dir, "f2.txt"))).toBe(true);
    expect(checkDeletes(base, dir, 3)).toBe(null);
    // Scoped to the job's cwd: deletions elsewhere in the repo are another job's.
    const subBase = deleteBaseline(join(dir, "sub"), 1);
    obfuscatedDelete(dir, 10, 20);
    expect(checkDeletes(subBase, join(dir, "sub"), 1)).toBe(null);
  });
});
