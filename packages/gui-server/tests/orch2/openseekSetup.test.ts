import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh install has no ~/.openseek/config.toml. Run in a child so the config module reads
// a clean HOME and no keys from this shell.
const status = (env: Record<string, string>) => {
  const home = mkdtempSync(join(tmpdir(), "openseek-setup-"));
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/(_API_KEY|_BASE_URL|^OPENSEEK_)/.test(k)),
  ) as Record<string, string>;
  const script = `const { openseekBackend } = await import(${JSON.stringify(join(import.meta.dir, "../../src/orch2/openseek.ts"))});
const [p] = openseekBackend().providers();
console.log(JSON.stringify({ status: p.status, auth: p.auth.status, message: p.message ?? null }));`;
  const out = Bun.spawnSync([process.execPath, "-e", script], { cwd: home, env: { ...clean, HOME: home, ...env } });
  return JSON.parse(out.stdout.toString().trim().split("\n").at(-1) ?? "null");
};

test("a fresh install without a key says how to set a model up", () => {
  const p = status({});
  expect(p.status).toBe("warning");
  expect(p.auth).toBe("unauthenticated");
  expect(p.message).toContain("openseek local");
});

test("a local vLLM from the environment is ready", () => {
  expect(status({ OPENSEEK_PROVIDER: "vllm", VLLM_BASE_URL: "http://127.0.0.1:8000/v1" }).status).toBe("ready");
});
