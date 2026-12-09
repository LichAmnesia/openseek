// Adapted from pingdotgg/t3code apps/web/src/state/auth.ts@962ed9cb (MIT). See NOTICE.
import { createAuthEnvironmentAtoms } from "@openseek-gui/client-runtime/state/auth";

import { connectionAtomRuntime } from "../connection/runtime";

export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime);
