// Real git + real shell gates; only the worker is faked.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "../src/fleet/gate.ts";
import { backupSnapshot } from "../src/fleet/backup.ts";
import { gitSnapshots } from "../src/fleet/snapshot.ts";
import { harness, pipeline } from "./fleet-harness.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) spawnSync("rm", ["-rf", d]);
});

const g = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim();

function repo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fleet-snap-")));
  dirs.push(base);
  const dir = join(base, "main");
  mkdirSync(join(dir, "app", "node_modules", "dep"), { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "node_modules\ndist/\n");
  writeFileSync(join(dir, "app", "src.txt"), "v1");
  writeFileSync(join(dir, "app", "node_modules", "dep", "index.js"), "dep");
  g(dir, "add", ".");
  g(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "root");
  return { base, dir };
}

test("create: untracked work is in the snapshot, ignored files are not, links resolve; main repo state untouched", async () => {
  const { base, dir } = repo();
  writeFileSync(join(dir, "app", "new.txt"), "untracked");
  writeFileSync(join(dir, "app", "staged.txt"), "s");
  g(dir, "add", "app/staged.txt");
  const head = g(dir, "rev-parse", "HEAD");
  const status = g(dir, "status", "--porcelain");
  const info = await gitSnapshots.create({ cwd: join(dir, "app"), dir: join(base, "snaps", "batch-1"), links: ["node_modules"], message: "snap" });

  expect(g(dir, "rev-parse", "HEAD")).toBe(head);
  expect(g(dir, "status", "--porcelain")).toBe(status);
  expect(g(dir, "for-each-ref")).toBe(g(dir, "for-each-ref", "refs/heads/main")); // no new ref
  expect(info.root).toBe(join(base, "snaps", "batch-1"));
  expect(info.cwd).toBe(join(info.root, "app/")); // cwd is a subdirectory: gates run in its counterpart
  expect(readFileSync(join(info.cwd, "new.txt"), "utf8")).toBe("untracked");
  expect(readFileSync(join(info.cwd, "staged.txt"), "utf8")).toBe("s");
  expect(g(info.root, "rev-parse", "HEAD")).toBe(info.commit);
  expect(g(info.root, "rev-parse", "HEAD^")).toBe(head);
  expect(lstatSync(join(info.cwd, "node_modules")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(info.cwd, "node_modules"))).toBe(join(dir, "app", "node_modules"));
  expect(readFileSync(join(info.cwd, "node_modules", "dep", "index.js"), "utf8")).toBe("dep");

  // Later edits in the main tree do not reach the snapshot.
  writeFileSync(join(dir, "app", "src.txt"), "v2");
  expect(readFileSync(join(info.cwd, "src.txt"), "utf8")).toBe("v1");

  // Removal takes build output along but never follows the dependency link.
  mkdirSync(join(info.cwd, "dist"));
  writeFileSync(join(info.cwd, "dist", "BUILD_ID"), "x");
  await gitSnapshots.remove(join(dir, "app"), info.root);
  expect(existsSync(info.root)).toBe(false);
  expect(readFileSync(join(dir, "app", "node_modules", "dep", "index.js"), "utf8")).toBe("dep");
  expect(g(dir, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

test("create replaces its own earlier snapshot, but refuses a directory that is not a worktree", async () => {
  const { base, dir } = repo();
  const target = join(base, "snaps", "batch-1");
  await gitSnapshots.create({ cwd: dir, dir: target, links: [], message: "a" });
  writeFileSync(join(target, "leftover"), "build");
  writeFileSync(join(dir, "app", "src.txt"), "v2");
  const again = await gitSnapshots.create({ cwd: dir, dir: target, links: [], message: "b" });
  expect(existsSync(join(target, "leftover"))).toBe(false);
  expect(readFileSync(join(again.cwd, "app", "src.txt"), "utf8")).toBe("v2");

  const precious = join(base, "precious");
  mkdirSync(precious);
  writeFileSync(join(precious, "keep.txt"), "data");
  await expect(gitSnapshots.create({ cwd: dir, dir: precious, links: [], message: "c" })).rejects.toThrow(/cannot replace/);
  expect(readFileSync(join(precious, "keep.txt"), "utf8")).toBe("data");
});

test("create refuses a dir inside the work tree and a missing or tracked link", async () => {
  const { base, dir } = repo();
  await expect(gitSnapshots.create({ cwd: dir, dir: join(dir, "snaps"), links: [], message: "x" })).rejects.toThrow(/inside the work tree/);
  await expect(gitSnapshots.create({ cwd: dir, dir: join(base, "s1"), links: ["nope"], message: "x" })).rejects.toThrow(/does not exist/);
  await expect(gitSnapshots.create({ cwd: dir, dir: join(base, "s2"), links: ["app/src.txt"], message: "x" })).rejects.toThrow(/already in the snapshot/);
});

test("the full batch flow on a real repo: build isolated from later writes, unfrozen writer runs, worktree gone at close", async () => {
  const { base, dir } = repo();
  const p = pipeline({
    cwd: dir,
    seats: 3,
    stages: [
      { id: "SPEC", prompt: "spec {{job.id}}", writes: "reports" },
      { id: "ENGINE", prompt: "engine {{job.id}}" },
      {
        id: "INTEGRATE",
        prompt: "integrate",
        batch: { min: 2, max: 2, snapshot: true, snapshotDir: join(base, "snaps"), snapshotLinks: ["app/node_modules"] },
        gate: 'mkdir -p dist && cp app/src.txt dist/BUILD_ID && test -f app/node_modules/dep/index.js && test "$FLEET_SNAPSHOT_DIR" = "$PWD"',
        fingerprint: "cat dist/BUILD_ID",
      },
      { id: "QA", prompt: "qa {{job.id}}", role: "qa", repair: "ENGINE" },
    ],
    jobs: [{ id: "a" }, { id: "b" }, { id: "c" }],
  });
  const h = harness(p, undefined, undefined, { runGate, snapshot: gitSnapshots });
  await h.tick(); // a b c SPEC
  h.finish("a", {});
  h.finish("b", {});
  await h.tick(); // a b ENGINE
  h.finish("a", {});
  h.finish("b", {});
  await h.tick(); // batch open, integrator running
  h.finish("c", {});
  await h.tick();
  expect(h.ledger.job("t", "c")?.status).toBe("parked");
  const id = h.ledger.activeBatch("t")?.id ?? 0;
  h.agents.updateRun(h.ledger.batch(id)?.run_id ?? "", { status: "completed", result_json: JSON.stringify({ status: "done", summary: "i" }) });
  await h.tick();
  const b = h.ledger.batch(id);
  expect(b?.status).toBe("qa");
  expect(b?.fingerprint).toBe("v1");
  const snap = join(base, "snaps", `batch-${id}`);
  expect(b?.snapshot_root).toBe(snap);
  expect(readFileSync(join(snap, "dist", "BUILD_ID"), "utf8")).toBe("v1");
  expect(existsSync(join(dir, "dist"))).toBe(false); // nothing built in place

  // The writer unfrozen by the build changes the main tree; QA's re-check still sees batch 1's build.
  expect(h.ledger.job("t", "c")?.status).toBe("running");
  expect(h.ledger.job("t", "a")?.status).toBe("running");
  writeFileSync(join(dir, "app", "src.txt"), "v2-from-c");
  await backupSnapshot(dir, "refs/heads/fleet-backup", "still fine alongside a live worktree");
  h.finish("a", {});
  await h.tick();
  expect(h.ledger.job("t", "a")?.status).toBe("done");
  expect(h.ledger.job("t", "a")?.hold_kind).toBeNull();

  h.finish("b", {});
  await h.tick();
  await h.sched.drain();
  expect(h.ledger.batch(id)?.status).toBe("closed");
  expect(existsSync(snap)).toBe(false);
  expect(g(dir, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(readFileSync(join(dir, "app", "node_modules", "dep", "index.js"), "utf8")).toBe("dep");
});
