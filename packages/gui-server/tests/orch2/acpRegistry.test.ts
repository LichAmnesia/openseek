import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AcpRegistry,
  registryAgentName,
  registryPlatform,
  registryProviderSnapshots,
  writeAgentsFile,
} from "../../src/orch2/acpRegistry.ts";

const dir = mkdtempSync(join(tmpdir(), "acp-registry-"));

function archive(files: Record<string, string>, name = "agent.tar.gz"): Uint8Array {
  const src = join(dir, `src-${Math.random()}`);
  mkdirSync(src);
  for (const [file, body] of Object.entries(files)) writeFileSync(join(src, file), body, { mode: 0o755 });
  const out = join(dir, `${Math.random()}-${name}`);
  Bun.spawnSync(["tar", "-czf", out, "-C", src, "."]);
  return new Uint8Array(readFileSync(out));
}

const good = archive({ "my-agent": "#!/bin/sh\necho hi\n" });
const sha = createHash("sha256").update(good).digest("hex");
const platform = registryPlatform();

const registryJson = {
  version: "1",
  agents: [
    {
      id: "my-agent",
      name: "My Agent",
      version: "1.0.0",
      description: "Writes code over ACP",
      authors: ["Someone"],
      distribution: { binary: { [platform]: { archive: "https://example.test/my-agent.tar.gz", cmd: "./my-agent", args: ["--acp"], sha256: sha } } },
    },
    {
      id: "bad-sum",
      name: "Bad Sum",
      version: "1.0.0",
      distribution: { binary: { [platform]: { archive: "https://example.test/my-agent.tar.gz", cmd: "./my-agent", sha256: "0".repeat(64) } } },
    },
    { id: "npx-agent", name: "Npx Agent", version: "2.0.0", distribution: { npx: { package: "npx-agent@2.0.0", args: ["--acp"] } } },
    { id: "elsewhere", name: "Elsewhere", version: "1.0.0", distribution: { binary: { "plan9-mips": { archive: "https://x.test/a.tgz", cmd: "a" } } } },
    { id: "BAD ID", name: "x", version: "1", distribution: {} },
  ],
};

const fetcher = (async (url: string) =>
  String(url).endsWith("registry.json")
    ? new Response(JSON.stringify(registryJson))
    : new Response(good)) as unknown as typeof fetch;

const registry = new AcpRegistry({ root: join(dir, "root"), fetch: fetcher, which: (name) => (name === "npx" ? "/usr/bin/npx" : null) });

test("search lists agents that can run here, matching every word", async () => {
  const all = await registry.search({ query: "" });
  expect(all.agents.map((a) => a.id)).toEqual(["my-agent", "bad-sum", "npx-agent"]);
  expect(all.agents[0]).toMatchObject({ distribution: "binary", integrity: "sha256", authors: ["Someone"], license: null });
  expect((await registry.search({ query: "acp code" })).agents.map((a) => a.id)).toEqual(["my-agent"]);
});

test("preparing a binary agent downloads, checks and unpacks it", async () => {
  expect(await registry.prepare({ agentId: "my-agent" })).toEqual({
    agentId: "my-agent",
    version: "1.0.0",
    distribution: "binary",
    prepared: true,
  });
  const command = registry.commandFor({ agentId: "my-agent", distribution: "auto" })!.command;
  expect(command[0]).toBe(join(dir, "root", "my-agent", "1.0.0", "my-agent"));
  expect(command[1]).toBe("--acp");
  await expect(registry.prepare({ agentId: "bad-sum" })).rejects.toMatchObject({ reason: "checksum_mismatch" });
  await expect(registry.prepare({ agentId: "nope" })).rejects.toMatchObject({ reason: "agent_not_found" });
  expect(registry.uninstallManagedBinary({ agentId: "my-agent" })).toEqual({ agentId: "my-agent", removed: true });
  expect(existsSync(join(dir, "root", "my-agent"))).toBe(false);
});

test("an npx agent runs through npx; a typed command runs as typed", async () => {
  await registry.prepare({ agentId: "npx-agent" });
  expect(registry.commandFor({ agentId: "npx-agent" })!.command).toEqual(["/usr/bin/npx", "-y", "npx-agent@2.0.0", "--acp"]);
  expect(registry.commandFor({ source: "local", commandPath: "dsh", commandArgs: ["acp"] })!.command).toEqual(["dsh", "acp"]);
  expect(registry.commandFor({ agentId: "never-prepared" })).toBeNull();
});

test("an archive whose entries leave the folder is refused", async () => {
  const src = join(dir, "evil");
  mkdirSync(src);
  writeFileSync(join(src, "x"), "x");
  const out = join(dir, "evil.tar.gz");
  Bun.spawnSync(["tar", "-czf", out, "-C", src, "-s", ",^,../,", "x"]);
  const evil = new Uint8Array(readFileSync(out));
  const evilRegistry = new AcpRegistry({
    root: join(dir, "root2"),
    fetch: (async (url: string) =>
      String(url).endsWith("registry.json")
        ? new Response(JSON.stringify({ agents: [{ ...registryJson.agents[0], distribution: { binary: { [platform]: { archive: "https://e.test/a.tar.gz", cmd: "./x" } } } }] }))
        : new Response(evil)) as unknown as typeof fetch,
  });
  await expect(evilRegistry.prepare({ agentId: "my-agent" })).rejects.toMatchObject({ reason: "archive_invalid" });
});

test("registry instances become providers and ACP agent entries", async () => {
  await registry.prepare({ agentId: "my-agent" });
  const instances = {
    acpRegistry_my_agent: { driver: "acpRegistry", displayName: "My Agent", config: { agentId: "my-agent" } },
    acpRegistry_gone: { driver: "acpRegistry", config: { agentId: "never-prepared" } },
    codex: { driver: "codex" },
  };
  const snapshots = registryProviderSnapshots(instances, registry);
  expect(snapshots.map((s: any) => [s.instanceId, s.status, s.version])).toEqual([
    ["acpRegistry_my_agent", "ready", "1.0.0"],
    ["acpRegistry_gone", "error", null],
  ]);
  const userFile = join(dir, "user-agents.json");
  writeFileSync(userFile, JSON.stringify({ mine: { command: ["mine", "acp"] } }));
  const file = writeAgentsFile(join(dir, "gui-acp-agents.json"), [{ instanceId: "acpRegistry_my_agent", command: ["/x", "--acp"] }], userFile);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    mine: { command: ["mine", "acp"] },
    [registryAgentName("acpRegistry_my_agent")]: { command: ["/x", "--acp"] },
  });
  expect(registryAgentName("acpRegistry_My.Agent_with_a_very_long_name_indeed")).toMatch(/^r-[a-z0-9_-]{1,30}$/);
});
