// Adapted from pingdotgg/t3code packages/provider-core/src/server/instanceIdentity.ts@962ed9cb (MIT). See NOTICE.
import type { ProviderDriverKind, ServerProvider } from "@openseek-gui/contracts";

import type { ProviderInstance } from "@openseek-gui/provider-core/server/driver";
import type { ServerProviderDraft } from "@openseek-gui/provider-core/server/snapshotProbe";

export const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: input.driverKind,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });
