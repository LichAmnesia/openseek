import { afterAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { miscHandlers } from "../../src/rpc/handlers/misc.ts";
import { rpc } from "./harness.ts";

const info = { environmentId: "env-misc", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: miscHandlers(() => []) });
const call = rpc(server.port!);
afterAll(() => server.stop(true));

const first = (method: string, payload: unknown = {}) =>
  call.value((c) => c(method, payload).pipe(Stream.take(1), Stream.runCollect, Effect.map((a) => Array.from(a as Iterable<unknown>)[0])));

describe("misc server answers", () => {
  test("unary answers decode as upstream schemas", async () => {
    expect(await call.value((c) => c("server.refreshProviders", {}))).toEqual({ providers: [] });
    expect(await call.value((c) => c("server.getProviderRuntimeModeLimits", { instanceId: "openseek", cwd: "/tmp" }))).toEqual({ limits: [] });
    const discovery: any = await call.value((c) => c("server.discoverSourceControl", {}));
    expect(discovery.versionControlSystems[0].kind).toBe("git");
  });

  test("list subscriptions open with an empty snapshot", async () => {
    expect(((await first("subscribeAuthAccess")) as any).payload.clientSessions).toEqual([]);
  });

  test("empty integrations and usage decode", async () => {
    expect(await call.value((c) => c("tools.agentMcpServers", {}))).toEqual({ servers: [] });
    expect(((await call.value((c) => c("mcpGateway.servers", {}))) as any).enabled).toBe(false);
    expect(((await call.value((c) => c("issueTrackers.list", {}))) as any).trackers).toEqual([]);
    expect(((await call.value((c) => c("peerLinks.list", {}))) as any).links).toEqual([]);
    expect(((await call.value((c) => c("threadHandoff.options", { threadId: "t1" }))) as any).options).toEqual([]);
    const refused: any = await call
      .value((c) => c("threadHandoff.start", { threadId: "t1", environmentId: "env-2" }))
      .catch((e) => e);
    expect(refused._tag).toBe("ThreadHandoffError");
    const usage: any = await call.value((c) =>
      c("server.getUsageSummary", { sinceDay: "2026-12-01", untilDay: "2026-12-07", timeZone: "UTC" }),
    );
    expect(usage.buckets).toEqual([]);
  });
});
