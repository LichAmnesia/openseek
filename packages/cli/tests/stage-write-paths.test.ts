// R-6: a stage's write scope, from the pipeline down to the path policy and the macOS sandbox.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPathPolicy, outsideWritePaths } from "@openseek/session";
import { buildSandboxSpec, sandboxAvailable, sandboxProfile } from "../src/agent/sandbox.ts";
import { runPolicy } from "../src/agent/store.ts";
import { validatePipeline } from "../src/fleet/pipeline.ts";
import { harness, pipeline } from "./fleet-harness.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) spawnSync("rm", ["-rf", d]);
});

const CWD = "/work/app";
const req = (name: string, input: unknown) => ({ name, input, cwd: CWD }) as never;

describe("write path patterns", () => {
  const out = (p: string, ...patterns: string[]) => outsideWritePaths(join(CWD, p), CWD, patterns);
  test("** crosses directories, * and ? do not, a match covers what is under it", () => {
    expect(out("src/a/b/c.js", "src/a/**")).toBe(false);
    expect(out("src/a/b/c.js", "src/*/c.js")).toBe(true);
    expect(out("src/a/c.js", "src/*/c.js")).toBe(false);
    expect(out("src/a/c.js", "src/?/c.js")).toBe(false);
    expect(out("src/ab/c.js", "src/?/c.js")).toBe(true);
    expect(out("src/a/x.js", "src/a")).toBe(false);
    expect(out("src/ab/x.js", "src/a")).toBe(true);
    expect(out("a/b", "a/**/b")).toBe(false);
    expect(out("a/x/y/b", "a/**/b")).toBe(false);
    expect(out("a/xb", "a/**/b")).toBe(true);
    expect(out("test/x.test.mjs", "test/x.test.mjs")).toBe(false);
    expect(out("test/xatest.mjs", "test/x.test.mjs")).toBe(true); // a dot is a dot
    expect(outsideWritePaths("/elsewhere/f", CWD, ["src/**"])).toBe(false); // not under cwd: not this rule's business
  });
});

describe("path policy with writePaths", () => {
  const denies: string[] = [];
  const policy = createPathPolicy(CWD, { writeRoots: [CWD, "/snap"], writePaths: ["tools/x/**", "test/x.js"], onDeny: (_r, m) => denies.push(m) });
  const allowed = async (name: string, input: unknown) => (await policy(req(name, input))).allow;

  test("file tools: only the listed paths under cwd, with a message saying what is allowed", async () => {
    expect(await allowed("write", { path: "tools/x/a.js" })).toBe(true);
    expect(await allowed("edit", { path: join(CWD, "test/x.js") })).toBe(true);
    expect(await allowed("write", { path: "tools/y/a.js" })).toBe(false);
    expect(await allowed("edit", { path: "registry.js" })).toBe(false);
    expect(denies.at(-1)).toContain("may only write: tools/x/**, test/x.js");
    expect(await allowed("read", { path: "registry.js" })).toBe(true); // reads stay open
  });

  test("parsed shell writes too; other roots and temp dirs are not narrowed", async () => {
    expect(await allowed("bash", { command: "echo hi > tools/x/a.txt" })).toBe(true);
    expect(await allowed("bash", { command: "echo hi > registry.js" })).toBe(false);
    expect(await allowed("bash", { command: "cd tools/y && echo hi > a.txt" })).toBe(false);
    expect(await allowed("bash", { command: "cp a.js tools/y/a.js" })).toBe(false);
    expect(await allowed("bash", { command: "echo hi > /tmp/scratch.txt" })).toBe(true);
    expect(await allowed("bash", { command: "echo hi > /dev/null" })).toBe(true);
    expect(await allowed("write", { path: "/snap/build.log" })).toBe(true);
    expect(await allowed("bash", { command: "cat registry.js && npm test" })).toBe(true);
  });

  test("a write root nested in cwd stays writable", async () => {
    const nested = createPathPolicy(CWD, { writeRoots: [CWD, join(CWD, ".cache")], writePaths: ["src/**"] });
    expect((await nested(req("write", { path: ".cache/x" }))).allow).toBe(true);
    expect((await nested(req("write", { path: "other/x" }))).allow).toBe(false);
  });

  test("without writePaths nothing changes", async () => {
    const open = createPathPolicy(CWD, { writeRoots: [CWD] });
    expect((await open(req("write", { path: "registry.js" }))).allow).toBe(true);
  });
});

describe("pipeline.writePaths", () => {
  const stages = (over: object) => [
    { id: "spec", prompt: "s" },
    { id: "client", prompt: "c {{job.id}}", writePaths: ["src/{{job.slug}}/**", "test/{{job.slug}}.js"], ...over },
    { id: "page", prompt: "p" },
  ];
  const jobs = [{ id: "a", slug: "aa" }];

  test("rendered per job into the run's policy, told to the worker, and a new worker when the scope changes", async () => {
    const h = harness(pipeline({ seats: 1, jobs, stages: stages({}) }));
    await h.tick();
    expect(runPolicy(h.agents.getRun(h.run("a")) ?? { policy_json: "{}" }).writePaths).toBeUndefined();
    h.finish("a", {});
    await h.tick();
    const client = h.agents.getRun(h.run("a"));
    expect(runPolicy(client ?? { policy_json: "{}" }).writePaths).toEqual(["src/aa/**", "test/aa.js"]);
    expect(runPolicy(client ?? { policy_json: "{}" }).enableRules).toEqual(["no-delete"]); // on top of the pipeline policy
    expect(h.continued).toEqual([]);
    expect(h.launched.at(-1)?.prompt).toContain("Write scope for this stage: you may only change src/aa/**, test/aa.js");
    h.finish("a", {});
    await h.tick();
    expect(runPolicy(h.agents.getRun(h.run("a")) ?? { policy_json: "{}" }).writePaths).toBeUndefined(); // page is not limited by client's scope
    expect(h.continued).toEqual([]);
  });

  test("rejected at load when wrong", () => {
    const v = (over: object, j: object[] = jobs) => validatePipeline({ name: "ok", cwd: "/tmp", stages: stages(over), jobs: j } as never, "/");
    expect(() => v({})).not.toThrow();
    expect(() => v({ writePaths: [] })).toThrow(/non-empty/);
    expect(() => v({}, [{ id: "a" }])).toThrow(/writePaths: job a has no slug/);
    expect(() => v({ writePaths: ["../x"] })).toThrow(/inside cwd/);
    expect(() => v({ writePaths: ["/abs"] })).toThrow(/inside cwd/);
    expect(() => v({ writePaths: ['a"b'] })).toThrow(/double quote/);
    expect(() => v({ batch: { min: 2 } })).toThrow(/batch stage/);
  });
});

describe("macOS sandbox with writePaths", () => {
  test("Linux keeps cwd writable: bubblewrap cannot bind what does not exist yet", () => {
    const spec = buildSandboxSpec({ cwd: "/work/app", writeRoots: [], dbPath: "/tmp/a.sqlite", writePaths: ["src/**"], platform: "linux", home: "/h" });
    expect(spec.writeDirs).toContain("/work/app");
    expect(spec.writeRegexes).toBeUndefined();
  });

  const real = process.platform === "darwin" && sandboxAvailable() ? test : test.skip;
  real("shell commands can write only the scope, including new directories in it", () => {
    // Not under a temp dir: those are always writable.
    const base = realpathSync(mkdtempSync(join(homedir(), ".fleet-writepaths-")));
    dirs.push(base);
    const cwd = join(base, "repo");
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "registry.js"), "orig");
    const db = join(mkdtempSync(join(tmpdir(), "wp-")), "a.sqlite");
    const profile = sandboxProfile(buildSandboxSpec({ cwd, writeRoots: [], dbPath: db, writePaths: ["src/tools/x/**", "test/x.test.mjs"] }));
    const sh = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", cmd], { cwd, encoding: "utf8" });

    expect(sh("mkdir -p src/tools/x/deep && echo ok > src/tools/x/deep/a.js").status).toBe(0);
    expect(existsSync(join(cwd, "src/tools/x/deep/a.js"))).toBe(true);
    expect(sh("mkdir -p test && echo ok > test/x.test.mjs").status).toBe(0);

    const denied = sh("echo no > registry.js");
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain("not permitted");
    expect(sh("python3 -c \"open('src/tools/y.js','w').write('no')\"").status).not.toBe(0);
    expect(sh("echo no > test/xxtest.mjs").status).not.toBe(0); // the dot in the pattern is literal
    expect(sh("echo tmp > \"$TMPDIR/wp-scratch.txt\"").status).toBe(0);
    expect(existsSync(join(cwd, "src/tools/y.js"))).toBe(false);
  });
});
