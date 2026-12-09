// Adapted from pingdotgg/t3code packages/client-runtime/src/platform/source.ts@962ed9cb (MIT). See NOTICE.
import * as Context from "effect/Context";
import type * as Stream from "effect/Stream";

import type { PlatformConnectionRegistration } from "../connection/catalog.ts";

export class PlatformConnectionSource extends Context.Service<
  PlatformConnectionSource,
  {
    // Each emission is the full current set of platform-managed environments
    // (the primary local environment plus any desktop-local backends running
    // alongside it).
    readonly registrations: Stream.Stream<ReadonlyArray<PlatformConnectionRegistration>>;
  }
>()("@openseek-gui/client-runtime/platform/source/PlatformConnectionSource") {}
