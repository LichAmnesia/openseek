import { EnvironmentId } from "@openseek-gui/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import type { SettingsSearchItem } from "./settingsSearch";

const serverCapabilities = vi.hoisted((): { configs: ReadonlyMap<string, unknown> } => ({
  configs: new Map(),
}));

vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useServerConfigs: () => serverCapabilities.configs,
}));
vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [] as ReadonlyArray<SettingsSearchItem>,
  useHasSecretProvidersEnvironment: () => true,
  useHasMcpGatewayEnvironment: () => false,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function withServerCapabilities(capabilities: Record<string, boolean> | undefined) {
  serverCapabilities.configs = new Map(
    capabilities === undefined
      ? []
      : [[EnvironmentId.make("capability-host"), { capabilities }]],
  );
}

const SECTION_NAMES: ReadonlyArray<[string, RegExp]> = [
  ["General", /^General$/],
  ["Browser", /^Browser$/],
  ["Devices", /^Devices$/],
  ["Source control & issues", /Source control & issues/],
  ["Secrets", /^Secrets$/],
];

function section(screen: Awaited<ReturnType<typeof render>>, name: RegExp) {
  return screen.getByRole("button", { name });
}

it("shows the capability-gated settings sections while the server supports them", async () => {
  withServerCapabilities(undefined);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  for (const [, name] of SECTION_NAMES) {
    await expect.element(section(screen, name)).toBeInTheDocument();
  }
});

it("hides the settings sections whose server namespace is unsupported", async () => {
  withServerCapabilities({ preview: false, device: false, sourceControl: false, secrets: false });
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await expect.element(section(screen, /^General$/)).toBeInTheDocument();
  for (const [, name] of SECTION_NAMES.slice(1)) {
    await expect.element(section(screen, name)).not.toBeInTheDocument();
  }
});