// Adapted from pingdotgg/t3code apps/web/src/state/attachments.ts@962ed9cb (MIT). See NOTICE.
import { createAttachmentEnvironmentAtoms } from "@openseek-gui/client-runtime/state/attachments";

import { connectionAtomRuntime } from "../connection/runtime";

export const attachmentEnvironment = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
