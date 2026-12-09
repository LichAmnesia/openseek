// Adapted from pingdotgg/t3code apps/web/src/hooks/usePullRequestChecksRefresh.ts@962ed9cb (MIT). See NOTICE.
import { pullRequestChecksRefreshIntervalMs } from "@openseek-gui/client-runtime/pull-request-checks";
import type { PullRequestCheck } from "@openseek-gui/contracts";

import { useLiveRefresh } from "./useLiveRefresh";

export function usePullRequestChecksRefresh(input: {
  refresh: (() => void) | null;
  enabled: boolean;
  key: string;
  checks: ReadonlyArray<PullRequestCheck>;
}) {
  useLiveRefresh(input.refresh, {
    key: input.key,
    enabled: input.enabled,
    intervalMs: pullRequestChecksRefreshIntervalMs(input.checks),
  });
}
