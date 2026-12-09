import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupSnapshot } from "../src/fleet/backup.ts";

const g = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim();

test("backup ref snapshots tracked + untracked work without touching HEAD, index or work tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-bk-"));
  g(dir, "init", "-q", "-b", "main");
  g(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "root");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  writeFileSync(join(dir, "tool.js"), "v1");
  writeFileSync(join(dir, "staged.js"), "s");
  g(dir, "add", "staged.js");
  const head = g(dir, "rev-parse", "HEAD");
  const status = g(dir, "status", "--porcelain");
  const c1 = await backupSnapshot(dir, "refs/heads/fleet-backup", "batch 1");
  expect(g(dir, "rev-parse", "HEAD")).toBe(head);
  expect(g(dir, "status", "--porcelain")).toBe(status); // index + work tree untouched
  expect(g(dir, "show", "refs/heads/fleet-backup:tool.js")).toBe("v1");
  expect(g(dir, "rev-parse", "refs/heads/fleet-backup")).toBe(c1);
  // No change → same commit; a change → child commit of the previous snapshot.
  expect(await backupSnapshot(dir, "refs/heads/fleet-backup", "batch 2")).toBe(c1);
  writeFileSync(join(dir, "tool.js"), "v2");
  const c3 = await backupSnapshot(dir, "refs/heads/fleet-backup", "batch 3");
  expect(g(dir, "rev-parse", `${c3}^`)).toBe(c1);
  expect(g(dir, "show", "refs/heads/fleet-backup:tool.js")).toBe("v2");
  expect(readFileSync(join(dir, "tool.js"), "utf8")).toBe("v2");
});

test("a same-size edit in the second of the last `git add` still reaches the snapshot (racy git)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-bk-racy-"));
  g(dir, "init", "-q", "-b", "main");
  g(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "root");
  // Start a fresh second so add + edit share it; the snapshot then runs in a later second.
  await Bun.sleep(1000 - (Date.now() % 1000) + 5);
  writeFileSync(join(dir, "tool.js"), "v1");
  g(dir, "add", "tool.js");
  writeFileSync(join(dir, "tool.js"), "v2");
  await Bun.sleep(1000 - (Date.now() % 1000) + 5);
  await backupSnapshot(dir, "refs/heads/fleet-backup", "racy");
  expect(g(dir, "show", "refs/heads/fleet-backup:tool.js")).toBe("v2");
});
