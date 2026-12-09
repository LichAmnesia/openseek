import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compareVersions, ProviderUpdates, updateCommand } from "../../src/orch2/providerUpdates.ts";

const dir = mkdtempSync(join(tmpdir(), "openseek-provider-updates-"));

function setup(latest: string | null) {
  const versionFile = join(dir, `${crypto.randomUUID()}.txt`);
  writeFileSync(versionFile, "2.0.1");
  let changes = 0;
  const updates = new ProviderUpdates({
    lookup: (instanceId) =>
      instanceId === "claudeAgent"
        ? { driver: "claudeAgent", binary: "/fake/claude", version: readFileSync(versionFile, "utf8").trim() }
        : null,
    refresh: async () => {},
    changed: () => {
      changes += 1;
    },
    fetch: (async () =>
      latest === null ? new Response("down", { status: 503 }) : Response.json({ version: latest })) as unknown as typeof fetch,
    // A fake updater: writes the latest version where the fake CLI reads it.
    command: () => `printf '%s' '${latest ?? "2.0.1"}' > ${JSON.stringify(versionFile)} && echo updated`,
  });
  return { updates, changes: () => changes };
}

describe("provider updates", () => {
  test("an outdated CLI gets an advisory with an update, and updating re-reads its version", async () => {
    const { updates, changes } = setup("2.1.0");
    updates.check(["claudeAgent"]);
    await updates.settled();
    expect(changes()).toBeGreaterThan(0);
    expect(updates.fields("claudeAgent").versionAdvisory).toMatchObject({
      status: "behind_latest",
      currentVersion: "2.0.1",
      latestVersion: "2.1.0",
      canUpdate: true,
    });
    await updates.update("claudeAgent");
    const after = updates.fields("claudeAgent");
    expect(after.versionAdvisory).toMatchObject({ status: "current", currentVersion: "2.1.0", canUpdate: false });
    expect(after.updateState).toMatchObject({ status: "succeeded", message: "Updated to 2.1.0." });
  });

  test("offline leaves the advisory unknown and offers nothing", async () => {
    const { updates } = setup(null);
    updates.check(["claudeAgent"]);
    await updates.settled();
    expect(updates.fields("claudeAgent").versionAdvisory).toMatchObject({ status: "unknown", canUpdate: false });
    expect(updates.fields("codex")).toEqual({});
  });

  test("versions and commands", () => {
    expect(compareVersions("1.2.10", "1.2.9")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(updateCommand("claudeAgent", "/x/claude")).toBe('"/x/claude" update');
    expect(updateCommand("grok", "/x/grok")).toBeNull();
  });
});
