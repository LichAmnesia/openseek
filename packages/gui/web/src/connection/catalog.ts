// Adapted from pingdotgg/t3code apps/web/src/connection/catalog.ts@962ed9cb (MIT). See NOTICE.
import { createEnvironmentCatalogAtoms } from "@openseek-gui/client-runtime/state/connections";

import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);
