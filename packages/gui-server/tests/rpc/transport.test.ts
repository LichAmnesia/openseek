import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OrchestrationDispatchCommandError, WsRpcGroup } from "@openseek-gui/contracts";
import { joinSocketFrameParts } from "@openseek-gui/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import {
  ALL_RPC_METHODS,
  createRpcWebSocket,
  STREAM_RPC_METHODS,
  UNSUPPORTED_PERMISSION,
  upgradeRpcSocket,
  type WsData,
} from "../../src/rpc/server.ts";

let aborted = 0;
const handlers = {
  "server.probe": async () => ({ serverTime: "2026-12-07T00:00:00.000Z" }),
  "projects.ensureScratch": async () => {
    throw new OrchestrationDispatchCommandError({ message: "no workspace" });
  },
  subscribeTerminalMetadata: async function* (_payload: never, { signal }: { signal: AbortSignal }) {
    signal.addEventListener("abort", () => (aborted += 1));
    yield { type: "snapshot", terminals: [] };
    yield { type: "snapshot", terminals: [] };
    await new Promise(() => {});
  },
};

const ws = createRpcWebSocket(handlers as never);
const server = Bun.serve<WsData>({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request, srv) {
    if (new URL(request.url).pathname === "/ws") return upgradeRpcSocket(srv, request);
    return new Response("not found", { status: 404 });
  },
  websocket: ws,
});

const run = <A, E>(
  query: string,
  body: (client: any) => Effect.Effect<A, E, never>,
): Promise<Exit.Exit<A, E>> => {
  const url = `ws://127.0.0.1:${server.port}/ws${query}`;
  const socket = Socket.makeWebSocket(url).pipe(
    Effect.map((s) => (query.includes("frameParts") ? joinSocketFrameParts(s) : s)),
  );
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Layer.effect(Socket.Socket)(socket)),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerJson),
  );
  return Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup as never, { flatten: true });
        return yield* body(client);
      }),
    ).pipe(Effect.provide(protocol), Effect.timeout("5 seconds")) as Effect.Effect<A, E>,
  );
};

beforeAll(() => {});
afterAll(() => server.stop(true));

describe("rpc transport", () => {
  test("knows every upstream method and which ones stream", () => {
    expect(ALL_RPC_METHODS.length).toBe(274);
    expect(STREAM_RPC_METHODS.has("subscribeTerminalMetadata")).toBe(true);
    expect(STREAM_RPC_METHODS.has("server.probe")).toBe(false);
  });

  test("a plain request handler answers", async () => {
    const exit = await run("", (client) => client("server.probe", {}));
    expect(exit).toEqual(Exit.succeed({ serverTime: "2026-12-07T00:00:00.000Z" }));
  });

  test("an unserved request fails with the typed unsupported error", async () => {
    const exit = await run("", (client) => client("server.reclaimDatabaseSpace", {}));
    expect(Exit.isFailure(exit)).toBe(true);
    const reason = Exit.isFailure(exit) ? (exit.cause as any).reasons?.[0] : undefined;
    const error = reason?.error;
    expect(error?._tag).toBe("EnvironmentAuthorizationError");
    expect(error?.requiredPermission).toBe(UNSUPPORTED_PERMISSION);
  });

  test("a thrown contract error reaches the client typed", async () => {
    const exit = await run("", (client) =>
      client("projects.ensureScratch", {}).pipe(
        Effect.catchTag("OrchestrationDispatchCommandError" as never, (e: any) => Effect.succeed(e.message)),
      ),
    );
    expect(exit).toEqual(Exit.succeed("no workspace"));
  });

  test("a stream handler streams, with frame parts and an ack window", async () => {
    const before = aborted;
    const exit = await run("?frameParts=1&ackWindow=4", (client) =>
      client("subscribeTerminalMetadata", {}).pipe(Stream.take(2), Stream.runCollect),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(Array.from(exit.value as Iterable<unknown>).length).toBe(2);
    await Bun.sleep(100);
    expect(aborted).toBe(before + 1);
  });

  test("an unserved subscription stays open without items", async () => {
    const exit = await run("", (client) =>
      client("subscribeServerLifecycle", {}).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.timeoutOption("300 millis"),
      ),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect((exit.value as any)._tag).toBe("None");
  });
});
