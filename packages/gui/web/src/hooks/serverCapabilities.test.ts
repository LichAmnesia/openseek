import { describe, expect, it } from "vite-plus/test";

import type { SettingsSearchItem } from "../components/settings/settingsSearch";
import {
  filterSettingsSearchItemsByCapabilities,
  isSettingsPathSupported,
  readServerCapabilities,
  resolveServerCapabilities,
  SERVER_RPC_NAMESPACES,
} from "./serverCapabilities";

const allTrue = Object.fromEntries(SERVER_RPC_NAMESPACES.map((name) => [name, true]));

describe("readServerCapabilities", () => {
  it("treats a missing capabilities table as fully supported", () => {
    expect(readServerCapabilities({})).toEqual(allTrue);
    expect(readServerCapabilities(null)).toEqual(allTrue);
    expect(readServerCapabilities(undefined)).toEqual(allTrue);
    expect(readServerCapabilities({ capabilities: null })).toEqual(allTrue);
  });

  it("only an explicit false hides a namespace", () => {
    const capabilities = readServerCapabilities({ capabilities: { issues: false } });
    expect(capabilities.issues).toBe(false);
    expect(capabilities.pullRequests).toBe(true);
    expect(capabilities.secrets).toBe(true);
  });

  it("ignores unknown keys and non-false values", () => {
    const capabilities = readServerCapabilities({
      capabilities: { issues: "no", somethingElse: false },
    });
    expect(capabilities.issues).toBe(true);
    expect(Object.keys(capabilities).sort()).toEqual([...SERVER_RPC_NAMESPACES].sort());
  });
});

describe("resolveServerCapabilities", () => {
  it("offers everything while no server has answered", () => {
    expect(resolveServerCapabilities([])).toEqual(allTrue);
  });

  it("hides a namespace only when every loaded config hides it", () => {
    const capabilities = resolveServerCapabilities([
      { capabilities: { issues: false, device: false } },
      { capabilities: { issues: false, device: false } },
    ]);
    expect(capabilities.issues).toBe(false);
    expect(capabilities.device).toBe(false);
    expect(capabilities.cloud).toBe(true);
  });

  it("keeps a namespace offered when one config supports it, or declares no table", () => {
    expect(resolveServerCapabilities([{ capabilities: { issues: false } }, {}]).issues).toBe(true);
    expect(
      resolveServerCapabilities([{ capabilities: { issues: false } }]).issues,
    ).toBe(false);
  });
});

describe("settings capability gating", () => {
  it("maps settings pages to their namespace", () => {
    const off = readServerCapabilities({
      capabilities: { preview: false, device: false, secrets: false, sourceControl: false },
    });
    expect(isSettingsPathSupported("/settings/browser", off)).toBe(false);
    expect(isSettingsPathSupported("/settings/devices", off)).toBe(false);
    expect(isSettingsPathSupported("/settings/secrets", off)).toBe(false);
    expect(isSettingsPathSupported("/settings/source-control", off)).toBe(false);
    expect(isSettingsPathSupported("/settings/general", off)).toBe(true);
    expect(isSettingsPathSupported("/settings/general", readServerCapabilities({}))).toBe(true);
  });

  it("drops search entries by page, feature flag and item id", () => {
    const items: ReadonlyArray<SettingsSearchItem> = [
      { id: "general", title: "General", to: "/settings/general" },
      { id: "issue-trackers", title: "Issue trackers", to: "/settings/source-control" },
      { id: "secrets-vault", title: "Vaults", to: "/settings/secrets", secretProvidersOnly: true },
      { id: "cloud-voice", title: "Cloud", to: "/settings/voice", cloudOnly: true },
      { id: "peer-link", title: "Links", to: "/settings/connections", peerLinksOnly: true },
    ];
    const capabilities = readServerCapabilities({
      capabilities: { issueTrackers: false, secrets: false, cloud: false, peerLinks: false },
    });
    const kept = filterSettingsSearchItemsByCapabilities(items, capabilities).map(
      (item) => item.id,
    );
    expect(kept).toEqual(["general"]);
    expect(
      filterSettingsSearchItemsByCapabilities(items, readServerCapabilities({})).map(
        (item) => item.id,
      ),
    ).toEqual(["general", "issue-trackers", "secrets-vault", "cloud-voice", "peer-link"]);
  });
});