// Adapted from pingdotgg/t3code apps/web/src/advanceToNextThread.ts@962ed9cb (MIT). See NOTICE.
import type { ScopedThreadRef } from "@openseek-gui/contracts";

/** Snapshots the thread after `threadRef` in the list; the returned function navigates there. */
type PlanAdvanceToNextThread = (threadRef: ScopedThreadRef) => () => void;

let registeredPlanner: PlanAdvanceToNextThread | null = null;

export function registerAdvanceToNextThread(planner: PlanAdvanceToNextThread): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

/** Null means no sidebar is mounted to supply the list order. */
export function planAdvanceToNextThread(threadRef: ScopedThreadRef): (() => void) | null {
  return registeredPlanner?.(threadRef) ?? null;
}
