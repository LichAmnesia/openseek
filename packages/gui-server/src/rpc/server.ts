// The upstream WebSocket RPC surface, served over Bun.serve.
//
// Effect stays at this edge: the contracts' RpcGroup and effect's RpcServer encode and
// decode the wire (JSON frames, frame parts, ack window, heartbeat) exactly as the upstream
// client expects. Handlers behind it are plain functions over JSON wire values —
// `(payload) => Promise<A>` for a request, `(payload) => AsyncIterable<A>` for a stream.
import type { Server, ServerWebSocket } from "bun";
import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  RpcScopeAuthorization,
  WsRpcGroup,
} from "@openseek-gui/contracts";
import {
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  parseSocketAckWindow,
  splitLargeSocketFrames,
} from "@openseek-gui/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerRequest } from "effect/http";
import { type RpcGroup, RpcSchema, RpcSerialization, RpcServer } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import { BunWebSocketShim } from "./bunSocket.ts";
import { withOutputWindow } from "./upstream/outputProtocol.ts";
import { withSocketHeartbeat } from "./upstream/socketHeartbeat.ts";

/** A request handler resolves once; a stream handler yields until done or the client leaves. */
export type PlainHandler = (
  payload: never,
  context: { readonly signal: AbortSignal },
) => Promise<unknown> | AsyncIterable<unknown>;
export type PlainHandlers = Readonly<Record<string, PlainHandler>>;

/** Marks a method this server cannot serve yet; the UI hides features whose methods carry it. */
export const UNSUPPORTED_PERMISSION = "openseek.unsupported";

export function unsupportedError(method: string): EnvironmentAuthorizationError {
  return new EnvironmentAuthorizationError({
    message: `${method} is not available in OpenSeek yet.`,
    requiredScope: AuthOrchestrationReadScope,
    requiredPermission: UNSUPPORTED_PERMISSION,
  });
}

const group = WsRpcGroup as unknown as RpcGroup.RpcGroup<any>;
const rpcs = [...group.requests.values()] as ReadonlyArray<{
  readonly _tag: string;
  readonly payloadSchema: Schema.Top;
  readonly successSchema: Schema.Top;
}>;
const rpcByTag = new Map(rpcs.map((rpc) => [rpc._tag, rpc]));

/**
 * Plain handlers speak JSON: they receive the payload in its wire form and return wire-form
 * values (ISO strings, not DateTime). The edge converts both ways and rejects malformed output
 * with a defect that names the method, so a handler bug surfaces at its source.
 */
function wireCodecs(method: string) {
  const rpc = rpcByTag.get(method)!;
  const success = RpcSchema.isStreamSchema(rpc.successSchema)
    ? (rpc.successSchema as unknown as { readonly success: Schema.Top }).success
    : rpc.successSchema;
  const encodePayload = Schema.encodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema) as never);
  const decodeSuccess = Schema.decodeUnknownEffect(Schema.toCodecJson(success) as never);
  return {
    encodePayload: (payload: unknown) => Effect.orDie(encodePayload(payload) as Effect.Effect<never, unknown>),
    // A void handler resolves to undefined; the JSON codec of Void expects null.
    decodeSuccess: (value: unknown) =>
      (decodeSuccess(value === undefined ? null : value) as Effect.Effect<unknown, unknown>).pipe(
        Effect.mapError((cause) => new Error(`${method}: handler returned an invalid value: ${String(cause)}`)),
        Effect.orDie,
      ),
  };
}

export const ALL_RPC_METHODS: ReadonlyArray<string> = rpcs.map((rpc) => rpc._tag);
export const STREAM_RPC_METHODS: ReadonlySet<string> = new Set(
  rpcs.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema)).map((rpc) => rpc._tag),
);

/** Values thrown by plain handlers: contract errors (tagged) fail the call, anything else is a defect. */
const toFailure = (cause: unknown) =>
  Predicate.hasProperty(cause, "_tag") && typeof cause._tag === "string"
    ? Effect.fail(cause)
    : Effect.die(cause);

const loggedUnsupported = new Set<string>();

function adapt(method: string, handler: PlainHandler | undefined) {
  const isStream = STREAM_RPC_METHODS.has(method);
  if (handler === undefined) {
    // An unserved subscription stays open and silent (no client retry storm); a request fails typed.
    const note = () => {
      if (Bun.env.OPENSEEK_GUI_LOG_UNSUPPORTED && !loggedUnsupported.has(method)) {
        loggedUnsupported.add(method);
        console.warn(`[unsupported] ${method}`);
      }
    };
    return isStream
      ? () => (note(), Stream.never)
      : () => (note(), Effect.fail(unsupportedError(method)));
  }
  // Codecs are compiled on a method's first call: most methods are never called in a session,
  // and compiling all of them at boot held tens of MB.
  let compiled: ReturnType<typeof wireCodecs> | undefined;
  const compile = () => {
    if (compiled === undefined) compiled = wireCodecs(method);
    return compiled;
  };
  const codecs = {
    encodePayload: (payload: unknown) => compile().encodePayload(payload),
    decodeSuccess: (value: unknown) => compile().decodeSuccess(value),
  };
  if (isStream) {
    return (payload: never) =>
      Stream.unwrap(
        Effect.map(codecs.encodePayload(payload), (wire) => {
          const controller = new AbortController();
          const iterable = handler(wire as never, { signal: controller.signal }) as AsyncIterable<unknown>;
          return Stream.fromAsyncIterable(iterable, (cause) => cause).pipe(
            Stream.catch((cause: unknown) => Stream.fromEffect(toFailure(cause))),
            Stream.mapEffect(codecs.decodeSuccess),
            Stream.ensuring(Effect.sync(() => controller.abort())),
          );
        }),
      );
  }
  return (payload: never) =>
    Effect.flatMap(codecs.encodePayload(payload), (wire) =>
      Effect.callback<unknown, unknown>((resume, signal) => {
        Promise.resolve()
          .then(() => handler(wire as never, { signal }) as Promise<unknown>)
          .then(
            (value) => resume(codecs.decodeSuccess(value)),
            (cause) => resume(toFailure(cause)),
          );
      }),
    );
}

function handlersLayer(handlers: PlainHandlers) {
  const record: Record<string, (payload: never) => unknown> = {};
  for (const method of ALL_RPC_METHODS) record[method] = adapt(method, handlers[method]);
  return Layer.mergeAll(
    group.toLayer(Effect.succeed(record) as never) as Layer.Layer<never>,
    Layer.succeed(RpcScopeAuthorization)(((effect: unknown) => effect) as never) as Layer.Layer<never>,
  );
}

export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

interface Connection {
  readonly shim: BunWebSocketShim;
  readonly fiber: Fiber.Fiber<unknown, unknown>;
}

export interface WsData {
  readonly url: string;
  connection?: Connection;
}

/**
 * Websocket handlers for `Bun.serve`. Upgrade `/ws` with `server.upgrade(req, { data: { url } })`.
 * Each connection runs its own RpcServer, as upstream does, so ack windows are per client.
 */
export function createRpcWebSocket(handlers: PlainHandlers) {
  const layer = handlersLayer(handlers);
  return {
    open(ws: ServerWebSocket<WsData>) {
      const url = new URL(ws.data.url);
      const shim = new BunWebSocketShim(ws as ServerWebSocket<unknown>);
      const ackWindow = parseSocketAckWindow(url.searchParams.get(SOCKET_ACK_WINDOW_QUERY_PARAM));
      const splitFrames = url.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
      const program = Effect.gen(function* () {
        const socket = yield* Socket.fromWebSocket(Effect.succeed(shim as unknown as Socket.WebSocketLike), {
          disableReconnects: true,
        });
        const framed = withSocketHeartbeat(splitFrames ? splitLargeSocketFrames(socket) : socket);
        const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
        yield* RpcServer.make(group, WS_RPC_SERVER_OPTIONS).pipe(
          Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol, { ackWindow })),
          Effect.provide(layer),
          Effect.forkScoped,
        );
        const request = {
          headers: {},
          upgrade: Effect.succeed(framed),
        } as unknown as HttpServerRequest.HttpServerRequest;
        yield* httpEffect.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        // The protocol reads until the socket closes.
        yield* Effect.never;
      }).pipe(Effect.scoped, Effect.provide(RpcSerialization.layerJson));
      ws.data.connection = { shim, fiber: Effect.runFork(program as Effect.Effect<never>) };
    },
    message(ws: ServerWebSocket<WsData>, message: string | Buffer) {
      ws.data.connection?.shim.deliverMessage(message);
    },
    close(ws: ServerWebSocket<WsData>, code: number, reason: string) {
      const connection = ws.data.connection;
      if (!connection) return;
      connection.shim.deliverClose(code, reason);
      Effect.runFork(Fiber.interrupt(connection.fiber));
    },
  };
}

/** Upgrade helper for the `/ws` route; returns undefined when the upgrade succeeded. */
export function upgradeRpcSocket(server: Server<WsData>, request: Request): Response | undefined {
  return server.upgrade(request, { data: { url: request.url } satisfies WsData })
    ? undefined
    : new Response("websocket upgrade failed", { status: 400 });
}

export { Exit };
