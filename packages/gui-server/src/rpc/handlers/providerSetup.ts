// provider.auth.* and provider.install.*: sign-in and CLI install from Settings → Providers.
import { pushStream } from "../../orch2/handlers.ts";
import type { ProviderAuth } from "../../orch2/providerAuth.ts";
import type { ProviderInstall } from "../../orch2/providerInstall.ts";
import type { PlainHandlers } from "../server.ts";

type Target = { instanceId: string };

export function providerSetupHandlers(auth: ProviderAuth, install: ProviderInstall): PlainHandlers {
  return {
    "provider.auth.start": async (input: Target & { methodId?: string; callbackMode?: "server" | "client" }) =>
      auth.start(input),
    "provider.auth.respond": async (input: Target & { flowId: string; response: Record<string, unknown> }) =>
      auth.respond(input),
    "provider.auth.complete": async (input: Target & { flowId: string; callbackUrl: string }) => auth.complete(input),
    "provider.auth.cancel": async (input: Target & { flowId: string }) => auth.cancel(input),
    "provider.auth.removeMethod": async (input: Target) => auth.removeMethod(input.instanceId),
    "provider.auth.logout": async (input: Target) => auth.logout(input.instanceId),
    "provider.auth.subscribe": (input: Target, { signal }) =>
      pushStream<unknown>(signal, (push) => auth.subscribe(input.instanceId, push)),
    "provider.install.start": async (input: Target) => install.start(input.instanceId),
    "provider.install.cancel": async (input: Target & { operationId: string }) =>
      install.cancel(input.instanceId, input.operationId),
    "provider.install.remove": async (input: Target) => install.remove(input.instanceId),
    "provider.install.subscribe": (input: Target, { signal }) =>
      pushStream<unknown>(signal, (push) => install.subscribe(input.instanceId, push)),
  };
}
