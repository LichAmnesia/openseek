import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnSnapshots } from "../src/turn-snapshot.ts";

let root: string;
let repo: string;
let dir: string;
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "openseek-snap-")));
  repo = join(root, "repo");
  dir = join(root, "snaps");
  mkdirSync(repo);
  git("init", "-q");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(repo, "a.txt"), "one\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("restore reverts edits, deletions and additions, and can go forward again", async () => {
  writeFileSync(join(repo, "gone.txt"), "keep me\n");
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  const before = await snaps.take();
  expect(before).toMatch(/^[0-9a-f]{40}$/);

  writeFileSync(join(repo, "a.txt"), "two\n");
  rmSync(join(repo, "gone.txt"));
  mkdirSync(join(repo, "new", "deep"), { recursive: true });
  writeFileSync(join(repo, "new", "deep", "b file.txt"), "new\n");

  const undo = await snaps.restore(before as string);
  expect(undo.changed).toBe(3);
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
  expect(readFileSync(join(repo, "gone.txt"), "utf8")).toBe("keep me\n");
  expect(existsSync(join(repo, "new"))).toBe(false);

  await snaps.restore(undo.current);
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("two\n");
  expect(existsSync(join(repo, "gone.txt"))).toBe(false);
  expect(readFileSync(join(repo, "new", "deep", "b file.txt"), "utf8")).toBe("new\n");
});

test("the user's own repo is untouched", async () => {
  git("add", "a.txt");
  const statusBefore = git("status", "--porcelain");
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  const tree = await snaps.take();
  writeFileSync(join(repo, "a.txt"), "two\n");
  await snaps.restore(tree as string);
  expect(git("status", "--porcelain")).toBe(statusBefore);
  expect(() => git("rev-parse", "HEAD")).toThrow();
});

test("gitignored files are neither captured nor reverted", async () => {
  writeFileSync(join(repo, "ignored.txt"), "secret\n");
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  const tree = await snaps.take();
  writeFileSync(join(repo, "ignored.txt"), "changed\n");
  expect((await snaps.restore(tree as string)).changed).toBe(0);
  expect(readFileSync(join(repo, "ignored.txt"), "utf8")).toBe("changed\n");
});

test("the repo's info/exclude is honored", async () => {
  writeFileSync(join(repo, ".git", "info", "exclude"), "local.txt\n");
  writeFileSync(join(repo, "local.txt"), "x\n");
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  const tree = await snaps.take();
  writeFileSync(join(repo, "local.txt"), "y\n");
  expect((await snaps.restore(tree as string)).changed).toBe(0);
});

test("works from a subdirectory and covers the whole repo", async () => {
  mkdirSync(join(repo, "sub"));
  const snaps = createTurnSnapshots({ cwd: join(repo, "sub"), dir });
  const tree = await snaps.take();
  writeFileSync(join(repo, "a.txt"), "two\n");
  await snaps.restore(tree as string);
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
});

test("outside a git repo: take returns null, restore throws", async () => {
  const plain = join(root, "plain");
  mkdirSync(plain);
  const snaps = createTurnSnapshots({ cwd: plain, dir });
  expect(await snaps.take()).toBeNull();
  await expect(snaps.restore("abc")).rejects.toThrow("not a git repository");
});

test("a timed-out snapshot returns null instead of a stale tree", async () => {
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  expect(await snaps.take()).not.toBeNull();
  const hurried = createTurnSnapshots({ cwd: repo, dir, timeoutMs: 1 });
  writeFileSync(join(repo, "a.txt"), "two\n");
  expect(await hurried.take()).toBeNull();
});

test("restore refuses an unknown tree and leaves the files alone", async () => {
  const snaps = createTurnSnapshots({ cwd: repo, dir });
  await snaps.take();
  writeFileSync(join(repo, "a.txt"), "two\n");
  await expect(snaps.restore("0".repeat(40))).rejects.toThrow();
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("two\n");
});
