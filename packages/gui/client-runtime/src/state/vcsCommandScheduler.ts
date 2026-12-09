// Adapted from pingdotgg/t3code packages/client-runtime/src/state/vcsCommandScheduler.ts@962ed9cb (MIT). See NOTICE.
import type { EnvironmentId } from "@openseek-gui/contracts";

import { createAtomCommandScheduler, type AtomCommandConcurrency } from "./runtime.ts";

export const vcsCommandScheduler = createAtomCommandScheduler();

export const vcsCommandConcurrency: AtomCommandConcurrency<{
  readonly environmentId: EnvironmentId;
  readonly input: { readonly cwd: string };
}> = {
  mode: "serial",
  key: ({ environmentId, input }) => JSON.stringify([environmentId, input.cwd]),
};
