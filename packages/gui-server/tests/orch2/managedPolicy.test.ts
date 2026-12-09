import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ManagedPolicyError, loadManagedPolicy, policyGate } from "../../src/orch2/managedPolicy.ts";
import { AccessStore } from "../../src/auth/access.ts";
import { SettingsStore } from "../../src/rpc/settings.ts";

const POLICY = {
  schemaVersion: 1,
  organization: "Example Corp",
  supportUrl: "https://it.example.com",
  settings: {
    defaultThreadEnvMode: { value: "worktree", locked: false },
    enableAgentBrowserAccess: { value: false, locked: true },
  },
  limits: {
    maxRuntimeMode: "auto-accept-edits",
    clients: ["desktop", "local-browser"],
    providers: { allowedDrivers: ["openseek", "claudeAgent"] },
  },
};

const write = (value: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), "policy-")), "policy.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
};

describe("managed policy", () => {
  test("loads, summarizes and refuses what it cannot enforce", () => {
    expect(loadManagedPolicy(join(tmpdir(), "no-such-policy.json"))).toBeNull();
    const loaded = loadManagedPolicy(write(POLICY))!;
    expect(loaded.summary as unknown).toEqual({
      organization: "Example Corp",
      supportUrl: "https://it.example.com",
      lockedSettings: ["enableAgentBrowserAccess"],
      limits: {
        maxRuntimeMode: "auto-accept-edits",
        clients: ["desktop", "local-browser"],
        connect: false,
        providers: { allowedDrivers: ["openseek", "claudeAgent"] },
      },
    });
    expect(() => loadManagedPolicy(write({ ...POLICY, limits: { futureLimit: true } }))).toThrow(ManagedPolicyError);
    expect(() => loadManagedPolicy(write("{not json"))).toThrow(ManagedPolicyError);
  });

  test("gates runtime modes, drivers and remote clients", () => {
    const gate = policyGate(loadManagedPolicy(write(POLICY))!.summary);
    expect(gate.runtimeModeDenial("full-access")).toContain("Example Corp");
    expect(gate.runtimeModeDenial("approval-required")).toBeUndefined();
    expect(gate.clampRuntimeMode("full-access")).toBe("auto-accept-edits");
    expect(gate.driverDenial("codex")).toBe("Example Corp's policy does not allow the codex provider.");
    expect(gate.driverDenial("claudeAgent")).toBeUndefined();
    expect(gate.remoteDenial()).toBeDefined();
    const open = policyGate(undefined);
    expect([open.runtimeModeDenial("full-access"), open.driverDenial("codex"), open.remoteDenial()]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const access = new AccessStore();
    access.remoteDenial = gate.remoteDenial();
    expect(() => access.setExposure("network-accessible")).toThrow("Example Corp");
    expect(access.exposure).toBe("local-only");
  });

  test("defaults fill unset settings, locks win over the user and later patches", () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-settings-"));
    const path = join(dir, "gui-settings.json");
    writeFileSync(path, JSON.stringify({ enableAgentBrowserAccess: true }));
    const { document } = loadManagedPolicy(write(POLICY))!;
    const settings = new SettingsStore(path, {}, document);
    expect(settings.get()).toMatchObject({ defaultThreadEnvMode: "worktree", enableAgentBrowserAccess: false });
    settings.update({ patch: { enableAgentBrowserAccess: true, defaultThreadEnvMode: "local" } });
    expect(settings.get()).toMatchObject({ defaultThreadEnvMode: "local", enableAgentBrowserAccess: false });
  });
});
