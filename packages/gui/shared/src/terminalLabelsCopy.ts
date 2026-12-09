// Adapted from pingdotgg/t3code packages/shared/src/terminalLabelsCopy.ts@962ed9cb (MIT). See NOTICE.
import type { TerminalSummary } from "@openseek-gui/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { getTerminalLabel as getServerTerminalLabel, terminalNumber } from "./terminalLabels.ts";

/** @public */
export function getTerminalLabel(terminalId: string, resolve: M = mFallback): string {
  const numericSuffix = terminalNumber(terminalId);
  return numericSuffix ? resolve(msg`Terminal ${{ number: numericSuffix }}`) : terminalId;
}

/**
 * The server sends the running process name, or its English idle default, which is shown translated.
 * @public
 */
export function resolveTerminalSessionLabel(
  terminalId: string,
  summary: Pick<TerminalSummary, "label" | "hasRunningSubprocess"> | null | undefined,
  resolve: M = mFallback,
): string {
  const trimmed = summary?.label.trim();
  const isIdleDefault =
    !summary?.hasRunningSubprocess && trimmed === getServerTerminalLabel(terminalId);
  return trimmed && !isIdleDefault ? trimmed : getTerminalLabel(terminalId, resolve);
}
