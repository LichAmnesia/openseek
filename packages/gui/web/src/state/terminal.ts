// Adapted from pingdotgg/t3code apps/web/src/state/terminal.ts@962ed9cb (MIT). See NOTICE.
import { createTerminalEnvironmentAtoms } from "@openseek-gui/client-runtime/state/terminal";

import { connectionAtomRuntime } from "../connection/runtime";

// Annotated because plain tsc cannot name the factory's private TerminalMetadataFeed type in declaration emit; upstream has the same latent error under tsgo.
export const terminalEnvironment: ReturnType<typeof createTerminalEnvironmentAtoms> =
  createTerminalEnvironmentAtoms(connectionAtomRuntime);
