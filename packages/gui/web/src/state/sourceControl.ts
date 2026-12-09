// Adapted from pingdotgg/t3code apps/web/src/state/sourceControl.ts@962ed9cb (MIT). See NOTICE.
import { createSourceControlEnvironmentAtoms } from "@openseek-gui/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime";

export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);
