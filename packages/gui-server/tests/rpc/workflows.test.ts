import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { workflowHandlers } from "../../src/rpc/handlers/workflows.ts";
import { rpc } from "./harness.ts";

const directory = join(mkdtempSync(join(tmpdir(), "wf-")), "workflows");
const info = { environmentId: "env-wf", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: workflowHandlers({ directory }) });
const call = rpc(server.port!);
afterAll(() => server.stop(true));
const first = (method: string) =>
  call.value((c) => (c(method, {}) as any).pipe(Stream.take(1), Stream.runCollect, Effect.map((all: any) => [...all][0])));

describe("workflows without an engine", () => {
  test("lists and counts are empty and decode", async () => {
    expect(await first("workflows.subscribe")).toMatchObject({ workflows: [], runs: [], questions: [], definition: { problem: null } });
    expect(await first("workflows.counts")).toEqual({ needsYou: 0, active: 0, total: 0 });
    expect(((await call.value((c) => c("workflows.about", { subject: "https://x" }))) as any).runs).toEqual([]);
    const missing: any = await call.value((c) => c("workflows.get", { runId: "r1" })).catch((e) => e);
    expect(missing._tag).toBe("WorkflowRequestError");
  });

  test("definition files are saved, listed and deleted to a holding folder", async () => {
    const empty: any = await call.value((c) => c("workflows.getDefinition", {}));
    expect(empty).toMatchObject({ directory, single: false, files: [] });
    const saved: any = await call.value((c) => c("workflows.saveDefinition", { name: "triage.ts", source: "export default {}\n" }));
    expect(saved.changed).toBe(true);
    expect(saved.problems[0].file).toBe("triage.ts");
    const listed: any = await call.value((c) => c("workflows.getDefinition", {}));
    expect(listed.files.map((f: any) => [f.name, f.source])).toEqual([["triage.ts", "export default {}\n"]]);
    expect(listed.revision).toBeGreaterThan(empty.revision);
    const bad: any = await call.value((c) => c("workflows.saveDefinition", { name: "../x.ts", source: "" }));
    expect(bad.changed).toBe(false);
    expect(existsSync(join(directory, "..", "x.ts"))).toBe(false);
    const deleted: any = await call.value((c) => c("workflows.deleteDefinition", { name: "triage.ts" }));
    expect(deleted.changed).toBe(true);
    expect(existsSync(join(directory, "triage.ts"))).toBe(false);
    expect(readdirSync(join(directory, ".deleted"))).toHaveLength(1);
  });
});
