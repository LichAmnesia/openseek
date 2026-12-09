// Regression: several worker processes opening + appending to the same agent
// store at the same instant must not fail with SQLITE_BUSY (seen live when a
// fleet dispatched 2 workers in the same millisecond).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentStore } from "../src/agent/store.ts";

const dir = mkdtempSync(join(tmpdir(), "osk-conc-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("6 processes × 40 appends on one fresh store file", async () => {
  const db = join(dir, "agent.sqlite");
  const storeMod = resolve(import.meta.dir, "../src/agent/store.ts");
  const script = `
    const { AgentStore } = await import(${JSON.stringify(storeMod)});
    const s = new AgentStore(${JSON.stringify(db)});
    const id = process.argv.at(-1);
    for (let i = 0; i < 40; i++) s.appendEvent(id, "tick", { i });
    s.close();
  `;
  const procs = Array.from({ length: 6 }, (_, k) =>
    Bun.spawn(["bun", "-e", script, `r_${k}`], { stdout: "pipe", stderr: "pipe" }),
  );
  const codes = await Promise.all(procs.map((p) => p.exited));
  const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()));
  expect(errs.filter((e) => e.includes("SQLITE_BUSY"))).toEqual([]);
  expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
  const s = new AgentStore(db);
  const total = s.db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number };
  s.close();
  expect(total.n).toBe(240);
});
