import { afterAll, describe, expect, test } from "bun:test";
import { ExecutionEnvironmentDescriptor, WsRpcGroup } from "@openseek-gui/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";

const info = { environmentId: "env-test", label: "Test", serverVersion: "0.1.14", cwd: "/tmp/ws" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: bootHandlers(info) });
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

const call = <A>(body: (client: any) => Effect.Effect<A, unknown>) =>
  Effect.runPromiseExit(
    Effect.scoped(
      Effect.flatMap(RpcClient.make(WsRpcGroup as never, { flatten: true }), (client) => body(client)),
    ).pipe(
      Effect.provide(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(Layer.effect(Socket.Socket)(Socket.makeWebSocket(`ws://127.0.0.1:${server.port}/ws`))),
          Layer.provide(Socket.layerWebSocketConstructorGlobal),
          Layer.provide(RpcSerialization.layerJson),
        ),
      ),
      Effect.timeout("5 seconds"),
    ) as Effect.Effect<A, unknown>,
  );

describe("upstream environment boot", () => {
  test("serves a descriptor the client schema accepts", async () => {
    const body = await (await fetch(`${base}/.well-known/t3/environment`)).json();
    expect(() => Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(body)).not.toThrow();
  });

  test("reports an authenticated loopback session", async () => {
    const body = (await (await fetch(`${base}/api/auth/session`)).json()) as any;
    expect(body.authenticated).toBe(true);
    expect(body.scopes.length).toBeGreaterThan(0);
  });

  test("unknown API paths 404 as JSON instead of serving the app", async () => {
    const response = await fetch(`${base}/api/nope`);
    expect(response.status).toBe(404);
  });

  test("server.getConfig decodes as the upstream ServerConfig", async () => {
    const exit = await call((client) => client("server.getConfig", {}));
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect((exit.value as any).cwd).toBe("/tmp/ws");
  });

  test("the lifecycle stream opens with a welcome", async () => {
    const exit = await call((client) =>
      client("subscribeServerLifecycle", {}).pipe(Stream.take(1), Stream.runCollect),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect((Array.from(exit.value as any)[0] as any).type).toBe("welcome");
  });

  test("the shell stream opens with an empty snapshot, then synchronized", async () => {
    const exit = await call((client) =>
      client("orchestration.subscribeShell", {}).pipe(Stream.take(2), Stream.runCollect),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(Array.from(exit.value as any).map((item: any) => item.kind)).toEqual([
        "snapshot",
        "synchronized",
      ]);
    }
  });
});

describe("server settings", () => {
  test("getSettings returns upstream defaults; updateSettings patches, persists and broadcasts", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { SettingsStore } = await import("../../src/rpc/settings.ts");
    const path = join(mkdtempSync(join(tmpdir(), "settings-")), "gui-settings.json");
    const store = new SettingsStore(path, { openseek: { driver: "openseek" } });
    const local = startUpstreamServer({
      host: "127.0.0.1",
      port: 0,
      info,
      handlers: bootHandlers(info, () => [], store),
    });
    const { rpc } = await import("./harness.ts");
    const c = rpc(local.port!);
    try {
      const before: any = await c.value((client) => client("server.getSettings", {}));
      expect(before.providerInstances.openseek).toEqual({ driver: "openseek", enabled: true });
      const seen: unknown[] = [];
      store.onChange((next) => seen.push(next));
      await c.value((client) =>
        client("server.updateSettings", { patch: { keepAwakeWhileAgentsWork: true } }),
      );
      const after: any = await c.value((client) => client("server.getSettings", {}));
      expect(after.keepAwakeWhileAgentsWork).toBe(true);
      expect(seen.length).toBe(1);
      const reloaded = new SettingsStore(path).get() as any;
      expect(reloaded.keepAwakeWhileAgentsWork).toBe(true);
      expect(reloaded.providerInstances.openseek.enabled).toBe(true);
    } finally {
      local.stop(true);
    }
  });
});
