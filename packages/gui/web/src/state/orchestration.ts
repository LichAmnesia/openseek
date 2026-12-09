// Adapted from pingdotgg/t3code apps/web/src/state/orchestration.ts@962ed9cb (MIT). See NOTICE.
import { ORCHESTRATION_V2_WS_METHODS } from "@openseek-gui/contracts";
import { createOrchestrationEnvironmentAtoms } from "@openseek-gui/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@openseek-gui/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});
