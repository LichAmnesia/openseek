import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SettingsStore } from "../../src/rpc/settings.ts";

const server = (value: string, valueRedacted?: boolean) => ({
  enabled: true,
  transport: {
    type: "stdio",
    command: "gh-mcp",
    args: [],
    env: [
      { name: "GITHUB_TOKEN", value, sensitive: true, ...(valueRedacted ? { valueRedacted } : {}) },
      { name: "LOG", value: "debug", sensitive: false },
    ],
  },
});

test("sensitive MCP values stay off the wire and out of settings.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-secrets-"));
  const path = join(dir, "gui-settings.json");
  const store = new SettingsStore(path);
  store.update({ patch: { mcpServers: { github: server("ghp_secret") } } });

  const wire = store.get() as any;
  expect(wire.mcpServers.github.transport.env[0]).toMatchObject({ value: "", valueRedacted: true });
  expect(wire.mcpServers.github.transport.env[1]).toMatchObject({ value: "debug" });
  expect(readFileSync(path, "utf8")).not.toContain("ghp_secret");
  const secretsPath = join(dir, "gui-settings.secrets.json");
  expect(readFileSync(secretsPath, "utf8")).toContain("ghp_secret");
  expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
  expect(store.materialized().mcpServers.github!.transport).toMatchObject({
    env: [{ name: "GITHUB_TOKEN", value: "ghp_secret" }, { name: "LOG", value: "debug" }],
  });

  // Sending the redacted form back keeps the stored secret; a reload still has it.
  store.update({ patch: { mcpServers: { github: server("", true) } } });
  const reloaded = new SettingsStore(path);
  expect((reloaded.materialized().mcpServers.github!.transport as any).env[0].value).toBe("ghp_secret");

  // Removing the server removes its secret.
  reloaded.update({ patch: { mcpServers: { github: null } } });
  expect(readFileSync(secretsPath, "utf8")).not.toContain("ghp_secret");
});

test("API keys and sensitive provider variables stay off the wire and out of settings.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-field-secrets-"));
  const path = join(dir, "gui-settings.json");
  const secretsPath = join(dir, "gui-settings.secrets.json");
  const generator = (apiKey: string, baseUrl = "https://llm.example/v1") => ({
    kind: "openaiCompatible",
    baseUrl,
    apiKey,
    enabled: true,
  });
  const store = new SettingsStore(path);
  store.update({
    patch: { textGenerators: { local: generator("sk-field-secret") } },
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "codex_work",
      instance: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", value: "sk-env-secret", sensitive: true },
          { name: "RUST_LOG", value: "info", sensitive: false },
        ],
      },
    },
  });

  const wire = store.get() as any;
  expect(wire.textGenerators.local.apiKey).toBe("••••••");
  expect(wire.providerInstances.codex_work.environment[0]).toMatchObject({ value: "", valueRedacted: true });
  expect(wire.providerInstances.codex_work.environment[1]).toMatchObject({ value: "info" });
  const file = readFileSync(path, "utf8");
  expect(file).not.toContain("sk-field-secret");
  expect(file).not.toContain("sk-env-secret");
  expect(readFileSync(secretsPath, "utf8")).toContain("sk-field-secret");
  expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
  const materialized = store.materialized() as any;
  expect(materialized.textGenerators.local.apiKey).toBe("sk-field-secret");
  expect(materialized.providerInstances.codex_work.environment[0].value).toBe("sk-env-secret");

  // An unrelated patch and the redacted form sent back both keep the key, across a reload.
  store.update({ patch: { threadTitleInstructions: "short" } });
  store.update({ patch: { textGenerators: { local: wire.textGenerators.local } } });
  const reloaded = new SettingsStore(path);
  expect((reloaded.materialized() as any).textGenerators.local.apiKey).toBe("sk-field-secret");

  // A kept key is not sent to a new address.
  reloaded.update({
    patch: { textGenerators: { local: generator(wire.textGenerators.local.apiKey, "https://other.example/v1") } },
  });
  expect((reloaded.materialized() as any).textGenerators.local.apiKey).toBe("");
  expect(readFileSync(secretsPath, "utf8")).not.toContain("sk-field-secret");

  // Removing the instance removes its variable's secret.
  reloaded.update({ patch: {}, providerInstanceMutation: { operation: "remove", instanceId: "codex_work" } });
  expect(readFileSync(secretsPath, "utf8")).not.toContain("sk-env-secret");
});
