// Adapted from pingdotgg/t3code apps/web/src/state/paginatedBranches.ts@962ed9cb (MIT). See NOTICE.
import type { VcsListRefsResult } from "@openseek-gui/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

export function isPaginatedBranchesNextPagePending<E>(
  results: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, E>>,
): boolean {
  const lastResult = results.at(-1);
  return (
    results.length > 1 &&
    lastResult?.waiting === true &&
    Option.isNone(AsyncResult.value(lastResult))
  );
}
