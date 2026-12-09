// Adapted from pingdotgg/t3code apps/web/src/state/preview.ts@962ed9cb (MIT). See NOTICE.
import { createPreviewEnvironmentAtoms } from "@openseek-gui/client-runtime/state/preview";

import { connectionAtomRuntime } from "../connection/runtime";

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);
