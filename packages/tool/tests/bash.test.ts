import { afterEach, beforeEach, expect, test } from "bun:test";
import { KILL_GRACE_MS, PIPE_GRACE_MS } from "../src/run-bounded.ts";
import bash from "../src/tools/bash.ts";
import { cleanupTmpDir, makeCtx, makeTmpDir } from "./helpers.ts";

let cwd: string;

beforeEach(() => {
  cwd = makeTmpDir("openseek-bash-");
});

afterEach(() => {
  cleanupTmpDir(cwd);
});

test("bash echoes stdout with exit 0", async () => {
  const result = await bash.call({ command: "echo hello-bash" }, makeCtx(cwd));
  expect(result.kind).toBe("text");
  if (result.kind !== "text") throw new Error("unreachable");
  expect(result.text).toContain("# exit 0");
  expect(result.text).toContain("hello-bash");
});

test("bash captures non-zero exit code without erroring", async () => {
  const result = await bash.call({ command: "exit 7" }, makeCtx(cwd));
  expect(result.kind).toBe("text");
  if (result.kind !== "text") throw new Error("unreachable");
  expect(result.text).toContain("# exit 7");
});

test("bash captures stderr separately", async () => {
  const result = await bash.call(
    { command: "echo on-stdout && echo on-stderr 1>&2" },
    makeCtx(cwd),
  );
  expect(result.kind).toBe("text");
  if (result.kind !== "text") throw new Error("unreachable");
  expect(result.text).toContain("## stdout");
  expect(result.text).toContain("on-stdout");
  expect(result.text).toContain("## stderr");
  expect(result.text).toContain("on-stderr");
});

test("bash respects timeoutMs", async () => {
  const result = await bash.call(
    { command: "sleep 5", timeoutMs: 100 },
    makeCtx(cwd),
  );
  expect(result.kind).toBe("error");
  if (result.kind !== "error") throw new Error("unreachable");
  expect(result.message).toContain("timed out");
});

test("bash runs in ctx.cwd", async () => {
  await Bun.write(`${cwd}/marker.txt`, "x");
  const result = await bash.call({ command: "ls marker.txt" }, makeCtx(cwd));
  expect(result.kind).toBe("text");
  if (result.kind !== "text") throw new Error("unreachable");
  expect(result.text).toContain("marker.txt");
  expect(result.text).toContain("# exit 0");
});

// P10: waiting for the pipes alone hung forever once the shell was killed and its child kept them open.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidIn = async (file: string) => Number((await Bun.file(`${cwd}/${file}`).text()).trim());

test("a timeout kills the foreground child too, and keeps the output so far", async () => {
  const t0 = Date.now();
  const r = await bash.call({ command: "echo partial; sleep 40 & echo $! > pid; wait", timeoutMs: 300 }, makeCtx(cwd));
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(r.kind).toBe("error");
  if (r.kind !== "error") throw new Error("unreachable");
  expect(r.message).toContain("timed out after 300ms");
  expect(r.message).toContain("partial");
  await Bun.sleep(50);
  expect(alive(await pidIn("pid"))).toBe(false);
});

test("a timeout returns even when nothing else is running but a plain foreground child", async () => {
  const t0 = Date.now();
  const r = await bash.call({ command: "sleep 40; echo never", timeoutMs: 300 }, makeCtx(cwd));
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(r.kind).toBe("error");
});

test("a command that ignores SIGTERM is killed", async () => {
  const t0 = Date.now();
  const r = await bash.call({ command: "trap '' TERM; sleep 40 & echo $! > pid; wait; sleep 40", timeoutMs: 200 }, makeCtx(cwd));
  expect(r.kind).toBe("error");
  expect(Date.now() - t0).toBeLessThan(KILL_GRACE_MS + 1500);
  await Bun.sleep(50);
  expect(alive(await pidIn("pid"))).toBe(false);
});

test("a process that left the group and holds the pipes cannot hold the tool", async () => {
  const t0 = Date.now();
  await Bun.write(`${cwd}/escape.pl`, "use POSIX; POSIX::setsid(); open(F, '>pid'); print F $$; close F; sleep 30;");
  const r = await bash.call({ command: "perl escape.pl; echo never", timeoutMs: 300 }, makeCtx(cwd));
  expect(Date.now() - t0).toBeLessThan(KILL_GRACE_MS + PIPE_GRACE_MS + 1500);
  expect(r.kind).toBe("error");
  if (r.kind === "error") expect(r.message).toContain("still running");
  process.kill(await pidIn("pid"), "SIGKILL");
});

test("a background job survives a normal exit; the tool returns without waiting for it", async () => {
  const t0 = Date.now();
  const r = await bash.call({ command: "sleep 40 & echo $! > pid; echo started" }, makeCtx(cwd));
  expect(Date.now() - t0).toBeLessThan(PIPE_GRACE_MS + 1500);
  expect(r.kind).toBe("text");
  if (r.kind !== "text") throw new Error("unreachable");
  expect(r.text).toContain("# exit 0");
  expect(r.text).toContain("started");
  expect(r.text).toContain("still running");
  const pid = await pidIn("pid");
  expect(alive(pid)).toBe(true);
  process.kill(pid, "SIGKILL");
});

test("a redirected background job does not delay the result or add a note", async () => {
  const t0 = Date.now();
  const r = await bash.call({ command: "sleep 40 >/dev/null 2>&1 & echo $! > pid; echo ok" }, makeCtx(cwd));
  expect(Date.now() - t0).toBeLessThan(500);
  expect(r.kind === "text" && r.text).not.toContain("still running");
  process.kill(await pidIn("pid"), "SIGKILL");
});

test("abort kills the group and returns", async () => {
  const c = new AbortController();
  setTimeout(() => c.abort(), 150);
  const t0 = Date.now();
  const r = await bash.call({ command: "sleep 40 & echo $! > pid; wait", timeoutMs: 60_000 }, { ...makeCtx(cwd), abort: c.signal });
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(r.kind === "error" && r.message).toContain("cancelled");
  await Bun.sleep(50);
  expect(alive(await pidIn("pid"))).toBe(false);
});

test("all of a large output arrives", async () => {
  const r = await bash.call({ command: "head -c 300000 /dev/zero | tr '\\0' x" }, makeCtx(cwd));
  expect(r.kind === "text" && r.text.replace("# exit 0\n## stdout\n", "").length).toBe(300000);
});
