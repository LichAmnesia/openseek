// Adapted from pingdotgg/t3code apps/web/src/cloud/managedRelayLayer.ts@962ed9cb (MIT). See NOTICE.
import { DpopProof, ManagedRelay } from "@openseek-gui/client-runtime/relay";
import { RelayWebClientId } from "@openseek-gui/contracts/relay";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({ relayUrl, clientId: RelayWebClientId }).pipe(
    Layer.provideMerge(layerRelayDpopSigner),
  );
