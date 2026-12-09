// Adapted from pingdotgg/t3code apps/web/src/hooks/useActiveThreadRef.ts@962ed9cb (MIT). See NOTICE.
import { scopeThreadRef } from "@openseek-gui/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@openseek-gui/contracts";
import { useState } from "react";

function toThreadRef(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ScopedThreadRef | null {
  return environmentId !== null && threadId !== null
    ? scopeThreadRef(environmentId, threadId)
    : null;
}

/** Key by ids: streaming shell identity changes must not retrigger effects. */
export function useActiveThreadRef(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
): ScopedThreadRef | null {
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  const [ref, setRef] = useState(() => toThreadRef(environmentId, threadId));
  if ((ref?.environmentId ?? null) !== environmentId || (ref?.threadId ?? null) !== threadId) {
    const next = toThreadRef(environmentId, threadId);
    setRef(next);
    return next;
  }
  return ref;
}
