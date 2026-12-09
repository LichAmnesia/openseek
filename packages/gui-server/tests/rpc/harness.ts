// Drives a running environment through the real upstream RPC client, so every payload and
// result crosses the contracts' schemas exactly as the web app's would.
import { WsRpcGroup } from "@openseek-gui/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

export type Client = (tag: string, payload: unknown) => any;

export function rpc(port: number) {
  // Test payloads are loosely typed on purpose: the schemas, not tsc, check them at runtime.
  // biome-ignore lint/suspicious/noExplicitAny: see above
  const run = <A = any>(body: (client: Client) => Effect.Effect<A, unknown, any>, timeout = "5 seconds") =>
    Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(RpcClient.make(WsRpcGroup as never, { flatten: true }), (client) =>
          body(client as unknown as Client),
        ),
      ).pipe(
        Effect.provide(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(Layer.effect(Socket.Socket)(Socket.makeWebSocket(`ws://127.0.0.1:${port}/ws`))),
            Layer.provide(Socket.layerWebSocketConstructorGlobal),
            Layer.provide(RpcSerialization.layerJson),
          ),
        ),
        Effect.timeout(timeout as never),
      ) as Effect.Effect<A, unknown, never>,
    );
  /** Resolves the success value, or throws the failure (typed error or defect). */
  // biome-ignore lint/suspicious/noExplicitAny: see above
  const value = async (body: (client: Client) => Effect.Effect<any, unknown, any>, timeout?: string): Promise<any> => {
    const exit = await run(body, timeout);
    if (Exit.isSuccess(exit)) return exit.value;
    const reason = (exit.cause as any).reasons?.[0];
    throw reason?.error ?? reason?.defect ?? exit.cause;
  };
  return { run, value };
}
