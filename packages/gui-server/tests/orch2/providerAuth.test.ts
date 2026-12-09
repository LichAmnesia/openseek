import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProviderAuth } from "../../src/orch2/providerAuth.ts";

describe("provider auth", () => {
  test("signs a second account out under its own home, never the default one", async () => {
    // A fake `claude`: records the CLAUDE_CONFIG_DIR each command ran under.
    const dir = mkdtempSync(join(tmpdir(), "auth-"));
    const log = join(dir, "log");
    const cli = join(dir, "claude");
    writeFileSync(cli, `#!/bin/sh\necho "$* \${CLAUDE_CONFIG_DIR:-default}" >> "${log}"\n`);
    chmodSync(cli, 0o755);
    const auth = new ProviderAuth({
      resolve: (id) =>
        id === "claude_work"
          ? { driver: "claudeAgent", binary: cli, env: { CLAUDE_CONFIG_DIR: join(dir, "work") } }
          : { driver: "claudeAgent", binary: cli },
      onChanged: () => {},
    });
    await auth.logout("claude_work");
    await auth.logout("claudeAgent");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([`auth logout ${join(dir, "work")}`, "auth logout default"]);
  });
});
