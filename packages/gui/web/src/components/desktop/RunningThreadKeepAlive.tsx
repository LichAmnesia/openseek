// Adapted from pingdotgg/t3code apps/web/src/components/desktop/RunningThreadKeepAlive.tsx@962ed9cb (MIT). See NOTICE.
import { useAtomMount } from "@effect/atom-react";

import { runningThreadKeepAliveAtom } from "../../state/threads";

export function RunningThreadKeepAlive() {
  useAtomMount(runningThreadKeepAliveAtom);
  return null;
}
