// Adapted from pingdotgg/t3code apps/web/src/state/managedPolicy.test.ts@962ed9cb (MIT). See NOTICE.
import { ProviderDriverKind, type ManagedPolicySummary } from "@openseek-gui/contracts";
import { describe, expect, it } from "vite-plus/test";

import { managedInstanceLocks } from "./managedPolicy";

const codex = ProviderDriverKind.make("codex");

const policy: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: {
    providers: {
      lockedInstanceFields: {
        [codex]: ["config.binaryPath", "environment.OPENAI_BASE_URL", "environment.HTTPS_PROXY"],
      },
    },
  },
};

describe("managedInstanceLocks", () => {
  it("splits locked instance paths into config keys and environment names", () => {
    const locks = managedInstanceLocks(policy, codex);
    expect(locks && [...locks.configKeys]).toEqual(["binaryPath"]);
    expect(locks && [...locks.environmentNames]).toEqual(["OPENAI_BASE_URL", "HTTPS_PROXY"]);
    expect(locks?.reason).toBe("Managed by Example Corp.");
  });
});
