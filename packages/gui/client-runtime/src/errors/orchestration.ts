// Adapted from pingdotgg/t3code packages/client-runtime/src/errors/orchestration.ts@962ed9cb (MIT). See NOTICE.
import {
  OrchestrationDispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}

export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}
