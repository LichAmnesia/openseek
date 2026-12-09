// The Sharing & access stream: pairing links and paired browsers, as upstream's
// subscribeAuthAccess sends them (a snapshot, then one event per change).
import type { AccessStore } from "../../auth/access.ts";
import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";


export function accessHandlers(store: AccessStore): PlainHandlers {
  return {
    subscribeAuthAccess: (_payload: unknown, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        push({ version: 1, revision: store.revision, type: "snapshot", payload: store.snapshot() });
        return store.onChange((event) => {
          if (event.type === "exposure") return;
          push({ version: 1, revision: store.revision, type: event.type, payload: event.payload });
        });
      }),
  };
}
