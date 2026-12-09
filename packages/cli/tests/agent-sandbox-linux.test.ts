import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildSandboxSpec, type SandboxSpec, sandboxAvailable, wrapSandbox } from "../src/agent/sandbox.ts";
import { type BwrapFs, bwrapArgs, prepareBwrapDirs } from "../src/agent/sandbox-linux.ts";

/** In-memory filesystem: path → "dir" | "file"; children derive from the keys. */
function fakeFs(tree: Record<string, "dir" | "file">): BwrapFs & { made: string[] } {
  const made: string[] = [];
  return {
    made,
    kind: (p) => tree[p] ?? null,
    list: (d) => Object.keys(tree).filter((k) => k.startsWith(`${d}/`) && !k.slice(d.length + 1).includes("/")).map((k) => k.slice(d.length + 1)),
    mkdir: (d) => {
      made.push(d);
    },
  };
}

const spec: SandboxSpec = {
  writeDirs: ["/h/ws/proj/sub", "/h/ws/proj", "/tmp", "/h/.openseek/logs", "/private/tmp"],
  writeFiles: ["/h/.openseek/agent.sqlite", "/h/.openseek/sync-cache.json"],
  denyPaths: ["/h/.ssh", "/h/.docker/config.json", "/h/.aws"],
};
const tree = {
  "/h": "dir", "/h/ws": "dir", "/h/ws/proj": "dir", "/h/ws/proj/sub": "dir", "/tmp": "dir",
  "/h/.openseek": "dir", "/h/.openseek/logs": "dir",
  "/h/.openseek/agent.sqlite": "file", "/h/.openseek/agent.sqlite-wal": "file",
  "/h/.openseek/config.toml": "file", "/h/.openseek/skills": "dir", "/h/.openseek/fleet.sqlite": "file",
  "/h/.ssh": "dir", "/h/.docker": "dir", "/h/.docker/config.json": "file",
} as const;

/** The ops as [flag, ...operands] tuples, to assert relative order. */
const pos = (args: string[], ...op: string[]) => {
  for (let i = 0; i <= args.length - op.length; i++) if (op.every((x, j) => args[i + j] === x)) return i;
  return -1;
};

describe("bwrap argv", () => {
  const args = bwrapArgs(spec, fakeFs(tree));

  test("read-only root and private /dev come first, -- comes last", () => {
    expect(args.slice(0, 6)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--bind"]);
    expect(args.at(-1)).toBe("--");
  });

  test("never isolates pids or the network and never ties the worker to its parent", () => {
    for (const flag of ["--unshare-pid", "--unshare-net", "--unshare-all", "--die-with-parent", "--as-pid-1"]) expect(args).not.toContain(flag);
  });

  test("write roots are writable, parents before children, missing sources tolerated", () => {
    expect(pos(args, "--bind-try", "/tmp", "/tmp")).toBeGreaterThan(0);
    expect(pos(args, "--bind-try", "/h/ws/proj", "/h/ws/proj")).toBeLessThan(pos(args, "--bind-try", "/h/ws/proj/sub", "/h/ws/proj/sub"));
    expect(pos(args, "--bind-try", "/private/tmp", "/private/tmp")).toBeGreaterThan(0);
  });

  test("the db directory is writable, its other entries are not, the db and WAL are not re-protected", () => {
    const dirBind = pos(args, "--bind", "/h/.openseek", "/h/.openseek");
    expect(dirBind).toBeGreaterThan(0);
    for (const e of ["config.toml", "skills", "fleet.sqlite"]) {
      expect(pos(args, "--ro-bind", `/h/.openseek/${e}`, `/h/.openseek/${e}`)).toBeGreaterThan(dirBind);
    }
    expect(args).not.toContain("/h/.openseek/agent.sqlite");
    expect(args).not.toContain("/h/.openseek/agent.sqlite-wal");
  });

  test("a writeDir inside the db directory is reopened after the re-protection", () => {
    const logs = pos(args, "--bind-try", "/h/.openseek/logs", "/h/.openseek/logs");
    expect(logs).toBeGreaterThan(pos(args, "--ro-bind", "/h/.openseek/logs", "/h/.openseek/logs"));
  });

  test("secrets: dirs get a read-only tmpfs, files get /dev/null, absent ones nothing; all after write roots", () => {
    const lastBind = args.lastIndexOf("--bind-try");
    expect(pos(args, "--tmpfs", "/h/.ssh", "--remount-ro", "/h/.ssh")).toBeGreaterThan(lastBind);
    expect(pos(args, "--ro-bind", "/dev/null", "/h/.docker/config.json")).toBeGreaterThan(lastBind);
    expect(args).not.toContain("/h/.aws");
  });

  test("a db already under a write root needs no directory bind", () => {
    const a = bwrapArgs({ writeDirs: ["/tmp"], writeFiles: ["/tmp/x/a.sqlite"], denyPaths: [] }, fakeFs({ "/tmp": "dir", "/tmp/x": "dir", "/tmp/x/other": "file" }));
    expect(a).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--bind-try", "/tmp", "/tmp", "--"]);
  });

  test("prepare creates missing roots one level deep only", () => {
    const fs = fakeFs({ "/h": "dir", "/h/.cargo": "dir" });
    prepareBwrapDirs({ writeDirs: ["/h/.npm", "/h/.cargo/registry", "/h/Library/Caches", "/private/tmp", "/h"], writeFiles: [], denyPaths: [] }, fs);
    expect(fs.made).toEqual(["/h/.npm", "/h/.cargo/registry"]);
  });

  test("wrapSandbox picks bwrap on linux, keeps auto/require/off", () => {
    const fs = fakeFs(tree);
    const w = wrapSandbox(["bun", "x"], "auto", spec, true, { platform: "linux", fs });
    expect(w.sandboxed).toBe(true);
    expect(w.argv[0]).toBe("bwrap");
    expect(w.argv.slice(-3)).toEqual(["--", "bun", "x"]);
    expect(wrapSandbox(["bun"], "require", spec, true, { platform: "linux", fs }).sandboxed).toBe(true);
    expect(wrapSandbox(["bun"], "off", spec, true, { platform: "linux", fs })).toMatchObject({ argv: ["bun"], sandboxed: false });
    expect(wrapSandbox(["bun"], "auto", spec, false, { platform: "linux", fs })).toMatchObject({ argv: ["bun"], sandboxed: false });
    expect(() => wrapSandbox(["bun"], "require", spec, false, { platform: "linux", fs })).toThrow(/sandbox required/);
    expect(() => wrapSandbox(["bun"], "require", spec, true, { platform: "win32", fs })).toThrow(/sandbox required/);
  });
});

function run(argv: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(argv[0] as string, argv.slice(1), { encoding: "utf8", env: { ...process.env, ...env } });
}

describe.skipIf(process.platform !== "linux" || !sandboxAvailable())("bwrap (real, Linux)", () => {
  /** A fake home outside tmp, so its writes are not covered by the tmp allowance. */
  function fixture() {
    const home = realpathSync(mkdtempSync(join(homedir(), ".osk-sbx-home-")));
    const cwd = join(home, "proj");
    const outside = join(home, "other");
    for (const d of [cwd, outside, join(home, ".ssh"), join(home, ".openseek", "skills"), join(home, ".docker")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, ".ssh", "id"), "SECRET");
    writeFileSync(join(home, ".docker", "config.json"), "SECRET");
    writeFileSync(join(home, ".openseek", "config.toml"), "model = 'x'\n");
    const dbPath = join(home, ".openseek", "agent.sqlite");
    const s = buildSandboxSpec({ cwd, writeRoots: [], dbPath, home });
    return { home, cwd, outside, dbPath, s, cleanup: () => rmSync(home, { recursive: true, force: true }) };
  }

  test("child processes cannot write outside roots or read secrets; roots, tmp and db dir work", () => {
    const { home, cwd, outside, s, cleanup } = fixture();
    const tmp = mkdtempSync(join(tmpdir(), "osk-sbx-"));
    try {
      const script = [
        `echo a > ${cwd}/in.txt && echo IN_OK`,
        `echo b > ${outside}/out.txt 2>/dev/null || echo OUT_DENIED`,
        `python3 -c "open('${outside}/py.txt','w')" 2>/dev/null || echo PY_DENIED`,
        `python3 -c "import errno;\ntry:\n  open('${outside}/e.txt','w')\nexcept OSError as e: print('ERRNO', errno.errorcode[e.errno])"`,
        `cat ${home}/.ssh/id 2>/dev/null || echo SECRET_DENIED`,
        `cat ${home}/.docker/config.json | grep -q SECRET || echo FILE_SECRET_DENIED`,
        `echo x > ${home}/.ssh/new 2>/dev/null || echo SECRET_WRITE_DENIED`,
        `echo c > ${tmp}/t.txt && echo TMP_OK`,
        `echo d > ${home}/.openseek/agent.sqlite-wal && echo DB_OK`,
        `mkdir -p ${home}/.openseek/logs && echo l > ${home}/.openseek/logs/a.log && echo LOGS_OK`,
        `echo e >> ${home}/.openseek/config.toml 2>/dev/null || echo CONFIG_DENIED`,
        `echo f > ${home}/.openseek/skills/x 2>/dev/null || echo SKILLS_DENIED`,
        `rm -f ${home}/.openseek/config.toml 2>/dev/null; test -f ${home}/.openseek/config.toml && echo CONFIG_KEPT`,
        `echo g > ${home}/.bashrc 2>/dev/null || echo HOME_DENIED`,
        `ls /proc/$PPID/root/ >/dev/null 2>&1 || echo PROC_ROOT_DENIED`,
        "echo z > /dev/null && echo DEV_OK",
      ].join("; ");
      const w = wrapSandbox(["/bin/sh", "-c", script], "require", s);
      expect(w.argv[0]).toBe("bwrap");
      const r = run(w.argv);
      const out = r.stdout;
      for (const tag of ["IN_OK", "OUT_DENIED", "PY_DENIED", "SECRET_DENIED", "FILE_SECRET_DENIED", "SECRET_WRITE_DENIED", "TMP_OK", "DB_OK", "LOGS_OK", "CONFIG_DENIED", "SKILLS_DENIED", "CONFIG_KEPT", "HOME_DENIED", "PROC_ROOT_DENIED", "DEV_OK"]) {
        expect([tag, out.includes(tag)]).toEqual([tag, true]);
      }
      // bwrap's read-only mounts answer EROFS, where Seatbelt answers EPERM.
      expect(out).toContain("ERRNO EROFS");
      expect(out).not.toContain("SECRET\n");
      expect(existsSync(join(outside, "out.txt"))).toBe(false);
      expect(readFileSync(join(cwd, "in.txt"), "utf8")).toBe("a\n");
      expect(readFileSync(join(home, ".openseek", "config.toml"), "utf8")).toBe("model = 'x'\n");
    } finally {
      cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("the sandboxed process keeps its host pid, and network namespaces stay shared", () => {
    const { s, cleanup } = fixture();
    try {
      const w = wrapSandbox(["/bin/sh", "-c", "echo $$; readlink /proc/self/ns/net"], "require", s);
      const child = spawnSync(w.argv[0] as string, w.argv.slice(1), { encoding: "utf8" });
      const [pid, netns] = child.stdout.trim().split("\n");
      // Not 1 or 2: a pid namespace would make this small and signal the wrong process.
      expect(Number(pid)).toBeGreaterThan(2);
      expect(netns).toBe(run(["readlink", "/proc/self/ns/net"]).stdout.trim());
    } finally {
      cleanup();
    }
  });

  test("SQLite WAL stays one database across the sandbox boundary, even after the host closed last", async () => {
    const { dbPath, s, cleanup } = fixture();
    try {
      // Host creates the db and closes last, which unlinks -wal and -shm. A per-file bind would keep those dead inodes.
      const first = new Database(dbPath);
      first.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (who TEXT); INSERT INTO t VALUES ('host-1');");
      const argvBase = [process.execPath, "-e", `
        const { Database } = require("bun:sqlite");
        const db = new Database(${JSON.stringify(dbPath)});
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec("INSERT INTO t VALUES ('sandbox')");
        console.log("WROTE");
        await Bun.sleep(1500);
        console.log(JSON.stringify(db.query("SELECT who FROM t ORDER BY rowid").all().map((r) => r.who)));
        db.close();
      `];
      const w = wrapSandbox(argvBase, "require", s);
      first.close();
      expect(existsSync(`${dbPath}-wal`)).toBe(false);

      const child = spawn(w.argv[0] as string, w.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (b) => {
        out += String(b);
      });
      let err = "";
      child.stderr.on("data", (b) => {
        err += String(b);
      });
      for (let i = 0; i < 100 && !out.includes("WROTE"); i++) await Bun.sleep(50);
      expect([out, err]).toEqual([expect.stringContaining("WROTE"), ""]);

      // While the worker is live, the host sees its row and the worker must see the host's.
      const host = new Database(dbPath);
      host.exec("PRAGMA busy_timeout = 5000");
      expect((host.query("SELECT who FROM t ORDER BY rowid").all() as { who: string }[]).map((r) => r.who)).toEqual(["host-1", "sandbox"]);
      host.exec("INSERT INTO t VALUES ('host-2')");
      await new Promise((resolve) => child.on("close", resolve));
      expect(out).toContain('["host-1","sandbox","host-2"]');
      expect((host.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
      host.close();
    } finally {
      cleanup();
    }
  }, 20_000);

  test("the worker outlives the process that spawned bwrap", async () => {
    const { cwd, s, cleanup } = fixture();
    try {
      const marker = join(cwd, "survived");
      const w = wrapSandbox(["/bin/sh", "-c", `sleep 1; echo ok > ${marker}`], "require", s);
      // An intermediate shell that spawns bwrap in the background and exits at once, as `agent run` does.
      const launcher = `setsid ${w.argv.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")} >/dev/null 2>&1 &`;
      expect(run(["/bin/sh", "-c", launcher]).status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      for (let i = 0; i < 60 && !existsSync(marker); i++) await Bun.sleep(100);
      expect(existsSync(marker)).toBe(true);
    } finally {
      cleanup();
    }
  }, 15_000);
});
