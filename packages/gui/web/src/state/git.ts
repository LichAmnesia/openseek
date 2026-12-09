// Adapted from pingdotgg/t3code apps/web/src/state/git.ts@962ed9cb (MIT). See NOTICE.
import { createGitEnvironmentAtoms } from "@openseek-gui/client-runtime/state/git";

import { connectionAtomRuntime } from "../connection/runtime";

export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
