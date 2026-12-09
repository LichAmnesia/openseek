// Adapted from pingdotgg/t3code apps/web/src/state/issueTrackers.ts@962ed9cb (MIT). See NOTICE.
import { createIssueTrackerEnvironmentAtoms } from "@openseek-gui/client-runtime/state/issue-trackers";

import { connectionAtomRuntime } from "../connection/runtime";

export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);
