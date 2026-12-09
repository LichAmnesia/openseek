import "~/index.css";

import { EnvironmentId } from "@openseek-gui/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";

const serverCapabilities = vi.hoisted((): { configs: ReadonlyMap<string, unknown> } => ({
  configs: new Map(),
}));

vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useServerConfigs: () => serverCapabilities.configs,
}));
vi.mock("../localApi", async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: vi.fn() } }) as never,
}));

function panel(): RightPanelTabsProps {
  const noop = () => {};
  return {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces: [],
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: null,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: <div data-testid="surface-content" />,
  };
}

function withServerCapabilities(capabilities: Record<string, boolean> | undefined) {
  serverCapabilities.configs = new Map(
    capabilities === undefined
      ? []
      : [[EnvironmentId.make("environment-local"), { capabilities }]],
  );
}

it("offers browser, pull request and device surfaces while the server supports them", async () => {
  withServerCapabilities(undefined);
  await using screen = await render(<RightPanelTabs {...panel()} />);
  await expect
    .element(screen.getByRole("button", { name: /Terminal/ }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Browser/ }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Pull request/ }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Linked items/ }))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Device/ })).toBeInTheDocument();
});

it("hides the surfaces whose server namespace is unsupported", async () => {
  withServerCapabilities({ preview: false, pullRequests: false, device: false });
  await using screen = await render(<RightPanelTabs {...panel()} />);
  await expect
    .element(screen.getByRole("button", { name: /Terminal/ }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Browser/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Pull request/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Linked items/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Device/ }))
    .not.toBeInTheDocument();

  // The add-surface menu on the tab strip hides the same entries.
  await userEvent.click(screen.getByRole("button", { name: "Add panel surface" }));
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: /Terminal/ })).toBeInTheDocument();
  await expect
    .element(menu.getByRole("menuitem", { name: /Browser/ }))
    .not.toBeInTheDocument();
  await expect
    .element(menu.getByRole("menuitem", { name: /Device/ }))
    .not.toBeInTheDocument();
});