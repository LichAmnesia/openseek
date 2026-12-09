import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { TerminalManager, terminalHandlers } from "../../src/rpc/handlers/terminal.ts";
import { rpc } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "term-"));
const info = { environmentId: "env-term", label: "T", serverVersion: "0.1.14", cwd: dir };
const manager = new TerminalManager({ shell: ["/bin/sh"] });
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: terminalHandlers(manager) });
const call = rpc(server.port!);
afterAll(() => {
  manager.closeAll();
  server.stop(true);
});

const ids = { threadId: "thread-1", terminalId: "term-1" };

describe("terminal", () => {
  test("open starts a shell in cwd; written input echoes back as output events", async () => {
    const snapshot: any = await call.value((c) => c("terminal.open", { ...ids, cwd: dir, cols: 80, rows: 24 }));
    expect(snapshot.status).toBe("running");
    expect(snapshot.pid).toBeGreaterThan(0);
    const output: any = await call.value((c) =>
      Effect.gen(function* () {
        const fiber = yield* c("terminal.attach", { ...ids }).pipe(
          Stream.filter((e: any) => e.type === "output"),
          Stream.map((e: any) => e.data as string),
          Stream.scan(() => "", (acc: string, chunk: string) => acc + chunk),
          Stream.takeUntil((acc: unknown) => (acc as string).includes("marker-42")),
          Stream.runLast,
          Effect.forkChild,
        );
        yield* Effect.sleep("100 millis");
        yield* c("terminal.write", { ...ids, data: "echo marker-$((40+2))\n" });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(JSON.stringify(output)).toContain("marker-42");
  });

  test("a reattach replays history in its snapshot", async () => {
    await Bun.sleep(100);
    const [first]: any = await call.value((c) =>
      c("terminal.attach", { ...ids }).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(first.type).toBe("snapshot");
    expect(first.snapshot.history).toContain("marker-42");
  });

  test("metadata lists the session; resize and clear apply; close removes it", async () => {
    const [meta]: any = await call.value((c) =>
      c("subscribeTerminalMetadata", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(meta.terminals.map((t: any) => t.terminalId)).toEqual(["term-1"]);
    await call.value((c) => c("terminal.resize", { ...ids, cols: 100, rows: 30 }));
    await call.value((c) => c("terminal.clear", { ...ids }));
    expect(manager.get(ids.threadId, ids.terminalId)!.history).toBe("");
    await call.value((c) => c("terminal.close", { threadId: ids.threadId }));
    expect(manager.summaries()).toEqual([]);
    const missing = await call.run((c) => c("terminal.write", { ...ids, data: "x" }));
    expect(Exit.isFailure(missing)).toBe(true);
    expect(JSON.stringify(missing)).toContain("TerminalSessionLookupError");
  });

  test("a missing cwd fails typed", async () => {
    const exit = await call.run((c) => c("terminal.open", { threadId: "t2", terminalId: "x", cwd: join(dir, "nope") }));
    expect(JSON.stringify(exit)).toContain("TerminalCwdNotFoundError");
  });
});
