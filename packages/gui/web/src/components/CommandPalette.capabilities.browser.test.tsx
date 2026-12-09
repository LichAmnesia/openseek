import { EnvironmentId } from "@openseek-gui/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { CommandPalette } from "./CommandPalette";

const serverCapabilities = vi.hoisted((): { configs: ReadonlyMap<string, unknown> } => ({
  configs: new Map(),
}));
const fakeEnvironments = vi.hoisted((): { list: unknown[] } => ({ list: [] }));

vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useServerConfigs: () => serverCapabilities.configs,
}));
vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    useEnvironments: () => ({ ...actual.useEnvironments(), environments: fakeEnvironments.list }),
  };
});

const environmentId = EnvironmentId.make("capability-host");

function setup(capabilities: Record<string, boolean> | undefined) {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  fakeEnvironments.list = [
    {
      environmentId,
      label: "Laptop",
      pinned: false,
      connection: { phase: "available" },
      entry: { target: { _tag: "PrimaryConnectionTarget" } },
      // The environment's own descriptor advertises issues, so only the server
      // capability table can hide the entries below.
      serverConfig: {
        settings: {},
        environment: {
          platform: { os: "linux", arch: "x64" },
          capabilities: { issues: true },
        },
      },
    },
  ];
  serverCapabilities.configs = new Map(
    capabilities === undefined ? [] : [[environmentId, { capabilities }]],
  );
}

async function openPaletteActions() {
  const screen = await render(<CommandPalette>{null}</CommandPalette>);
  openCommandPalette({ query: ">" });
  // Actions-only mode lists "Add project" unconditionally; wait for it so the
  // absence checks below run against a rendered palette, not a pending one.
  await expect.element(page.getByRole("option", { name: /Add project/ })).toBeInTheDocument();
  return screen;
}

it("offers the pull requests and issues entries when the server supports them", async () => {
  setup(undefined);
  await using _screen = await openPaletteActions();
  await expect.element(page.getByRole("option", { name: /Open pull requests/ })).toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /Open issues/ })).toBeInTheDocument();
});

it("hides the pull requests and issues entries when the server does not support them", async () => {
  setup({ pullRequests: false, issues: false });
  await using _screen = await openPaletteActions();
  await expect.element(page.getByRole("option", { name: /Add project/ })).toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: /Open pull requests/ }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: /Open issues/ }))
    .not.toBeInTheDocument();
});