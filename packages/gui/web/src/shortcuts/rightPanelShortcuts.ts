// Adapted from pingdotgg/t3code apps/web/src/shortcuts/rightPanelShortcuts.ts@962ed9cb (MIT). See NOTICE.
import type { KeybindingCommand } from "@openseek-gui/contracts";

import { isContextMenuOpen } from "../contextMenuFallback";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (command === "rightPanel.close" || command === "rightPanel.toggle") && isContextMenuOpen();
}
