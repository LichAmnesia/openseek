// Adapted from pingdotgg/t3code apps/web/src/state/mcpApps.ts@962ed9cb (MIT). See NOTICE.
import { createMcpAppEnvironmentAtoms } from "@openseek-gui/client-runtime/state/mcp-apps";

import { connectionAtomRuntime } from "../connection/runtime";

export const mcpAppEnvironment = createMcpAppEnvironmentAtoms(connectionAtomRuntime);
