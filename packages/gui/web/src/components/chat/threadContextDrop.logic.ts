// Adapted from pingdotgg/t3code apps/web/src/components/chat/threadContextDrop.logic.ts@962ed9cb (MIT). See NOTICE.
import type { ScopedThreadRef } from "@openseek-gui/contracts";
import { threadContextRecord } from "@openseek-gui/shared/composerContextReferences";

export type ThreadContextDropRef = ScopedThreadRef & { readonly title?: string };

export function droppedThreadContextRecord(
  ref: ThreadContextDropRef,
  shell: { readonly title: string } | null,
) {
  const title = ref.title ?? shell?.title;
  return title === undefined ? null : threadContextRecord(ref, title);
}
