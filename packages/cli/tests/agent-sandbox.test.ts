import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyFromFlags, parseAgentFlags } from "../src/agent-cli.ts";
import { buildSandboxSpec, realPath, sandboxAvailable, sandboxProfile, wrapSandbox } from "../src/agent/sandbox.ts";
import { AgentStore, runPolicy } from "../src/agent/store.ts";

const spec = (home: string, cwd: string) => buildSandboxSpec({ cwd, writeRoots: [], dbPath: join(home, ".openseek", "agent.sqlite"), home });

describe("sandbox profile", () => {
  test("denies writes by default, allows roots/tmp/caches/db, denies secrets last", () => {
    const p = sandboxProfile(spec("/Users/u", "/Users/u/ws/proj"));
    expect(p.indexOf("(deny file-write*)")).toBeLessThan(p.indexOf("/Users/u/ws/proj"));
    expect(p).toContain('(subpath "/Users/u/.npm")');
    expect(p).toContain('(literal "/Users/u/.openseek/agent.sqlite-wal")');
    expect(p).not.toContain('"/Users/u/.openseek/config.toml"');
    expect(p.lastIndexOf("(deny file-read* file-write*")).toBeGreaterThan(p.indexOf("(allow file-write*"));
    expect(p).toContain('(subpath "/Users/u/.ssh")');
  });

  test("paths are resolved to real paths (/tmp → /private/tmp on macOS)", () => {
    if (process.platform !== "darwin") return;
    expect(realPath("/tmp/does-not-exist/x")).toBe("/private/tmp/does-not-exist/x");
  });

  test("wrap modes", () => {
    const s = spec("/h", "/h/p");
    expect(wrapSandbox(["bun", "x"], "off", s, true)).toMatchObject({ argv: ["bun", "x"], sandboxed: false });
    expect(wrapSandbox(["bun", "x"], "auto", s, false)).toMatchObject({ argv: ["bun", "x"], sandboxed: false });
    expect(() => wrapSandbox(["bun", "x"], "require", s, false)).toThrow(/sandbox required/);
    const w = wrapSandbox(["bun", "x"], "auto", s, true, { platform: "darwin" });
    expect(w.sandboxed).toBe(true);
    expect(w.argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    expect(w.argv.slice(-2)).toEqual(["bun", "x"]);
  });
});

describe.skipIf(process.platform !== "darwin" || !sandboxAvailable())("sandbox-exec (real, macOS)", () => {
  test("child processes cannot write outside roots or read secrets; roots, tmp and db work", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "osk-sbx-")));
    // Fake home outside tmp so its writes are not covered by the tmp allowance.
    const home = realPath(mkdtempSync(join(process.env.HOME ?? "/Users", ".osk-sbx-home-")));
    const cwd = join(home, "proj");
    const outside = join(home, "other");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id"), "SECRET");
    mkdirSync(join(home, ".openseek"), { recursive: true });
    const s = buildSandboxSpec({ cwd, writeRoots: [], dbPath: join(home, ".openseek", "agent.sqlite"), home });
    const script = [
      `echo a > ${cwd}/in.txt && echo IN_OK`,
      `echo b > ${outside}/out.txt 2>/dev/null || echo OUT_DENIED`,
      `python3 -c "open('${outside}/py.txt','w')" 2>/dev/null || echo PY_DENIED`,
      `cat ${home}/.ssh/id 2>/dev/null || echo SECRET_DENIED`,
      `echo c > ${base}/t.txt && echo TMP_OK`,
      `echo d > ${home}/.openseek/agent.sqlite-wal && echo DB_OK`,
      `echo e > ${home}/.openseek/config.toml 2>/dev/null || echo CONFIG_DENIED`,
    ].join("; ");
    const w = wrapSandbox(["/bin/sh", "-c", script], "auto", s);
    const r = spawnSync(w.argv[0] as string, w.argv.slice(1), { encoding: "utf8" });
    const out = r.stdout;
    for (const tag of ["IN_OK", "OUT_DENIED", "PY_DENIED", "SECRET_DENIED", "TMP_OK", "DB_OK", "CONFIG_DENIED"]) expect([tag, out.includes(tag)]).toEqual([tag, true]);
    expect(out).not.toContain("SECRET\n");
    expect(existsSync(join(outside, "out.txt"))).toBe(false);
    expect(readFileSync(join(cwd, "in.txt"), "utf8")).toBe("a\n");
    spawnSync("rm", ["-rf", home]);
  });
});

describe("run policy plumbing", () => {
  test("flags → RunPolicy, unknown ids rejected", () => {
    const f = parseAgentFlags(["x", "--allow-rule", "git-push", "--deny-cmd", "docker *", "--sandbox", "require"]);
    expect(policyFromFlags(f)).toEqual({ allowRules: ["git-push"], denyCommands: ["docker *"], sandbox: "require" });
    expect(policyFromFlags(parseAgentFlags(["--no-sandbox"]))).toEqual({ sandbox: "off" });
    expect(() => policyFromFlags(parseAgentFlags(["--allow-rule", "nope"]))).toThrow(/unknown --allow-rule/);
    expect(() => policyFromFlags(parseAgentFlags(["--sandbox", "maybe"]))).toThrow(/auto\|require\|off/);
  });

  test("policy persists on the run row; old stores get the column added", () => {
    const dir = mkdtempSync(join(tmpdir(), "osk-store-"));
    const path = join(dir, "a.sqlite");
    const s0 = new AgentStore(path);
    s0.db.exec("CREATE TABLE IF NOT EXISTS legacy (x)");
    s0.close();
    // Simulate a pre-policy store by dropping the column.
    const raw = new AgentStore(path);
    raw.db.exec("ALTER TABLE runs DROP COLUMN policy_json");
    raw.close();
    const s = new AgentStore(path);
    const row = s.createRun({ cwd: dir, prompt: "p", policy: { allowRules: ["git-push"], sandbox: "off" } });
    expect(runPolicy(row)).toEqual({ allowRules: ["git-push"], sandbox: "off" });
    expect(runPolicy({ policy_json: "garbage" })).toEqual({});
    s.close();
  });
});
