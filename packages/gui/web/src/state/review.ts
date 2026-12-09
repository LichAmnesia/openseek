// Adapted from pingdotgg/t3code apps/web/src/state/review.ts@962ed9cb (MIT). See NOTICE.
import { createReviewEnvironmentAtoms } from "@openseek-gui/client-runtime/state/review";

import { connectionAtomRuntime } from "../connection/runtime";

export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime);
