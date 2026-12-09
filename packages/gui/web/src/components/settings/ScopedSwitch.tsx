// Adapted from pingdotgg/t3code apps/web/src/components/settings/ScopedSwitch.tsx@962ed9cb (MIT). See NOTICE.
import type { ServerSettings } from "@openseek-gui/contracts";
import type { ComponentProps } from "react";

import { Switch } from "../ui/switch";
import { useScopedSettingsMixed } from "./useScopedSettings";

export function ScopedSwitch({
  settingKeys,
  checked,
  ...props
}: ComponentProps<typeof Switch> & { settingKeys: readonly (keyof ServerSettings)[] }) {
  const mixed = useScopedSettingsMixed(settingKeys);
  return <Switch {...props} mixed={mixed} checked={mixed ? false : checked} />;
}
