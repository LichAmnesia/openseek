import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { createScheduledTasks, nextFixedTime, nextRun } from "../../src/rpc/handlers/scheduledTasks.ts";
import { rpc } from "./harness.ts";

const file = join(mkdtempSync(join(tmpdir(), "sched-")), "tasks.json");
let clock = Date.parse("2026-12-07T10:00:00Z");
const launched: any[] = [];
const sent: Array<[string, string]> = [];
const tasks = createScheduledTasks({
  file,
  now: () => clock,
  timeZone: "UTC",
  launch: async (input) => {
    launched.push(input);
    return { threadId: `thread-${launched.length}` };
  },
  send: async (threadId, text) => {
    if (threadId === "gone") throw new Error("Thread gone not found.");
    sent.push([threadId, text]);
  },
});
const info = { environmentId: "env-sched", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({ host: "127.0.0.1", port: 0, info, handlers: tasks.handlers });
const call = rpc(server.port!);
afterAll(() => {
  tasks.stop();
  server.stop(true);
});
const first = (method: string) =>
  call.value((c) => (c(method, {}) as any).pipe(Stream.take(1), Stream.runCollect, Effect.map((all: any) => [...all][0])));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const base = {
  title: "Nightly triage",
  prompt: "Triage new issues",
  enabled: true,
  projectId: "p1",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "openseek", model: "qwen" },
  runtimeMode: "auto",
  interactionMode: "default",
};

describe("scheduled tasks", () => {
  test("upsert computes the next run, persists and lists", async () => {
    const { task }: any = await call.value((c) =>
      c("scheduledTasks.upsert", { ...base, schedule: { type: "interval", everyMs: 3_600_000 } }),
    );
    expect(task.nextRunAt).toBe("2026-12-07T11:00:00.000Z");
    expect(task.threadMode).toBe("new_thread");
    expect(task.lastRunStatus).toBe("never");
    const listed: any = await first("scheduledTasks.subscribe");
    expect(listed.timeZone).toBe("UTC");
    expect(listed.tasks.map((t: any) => t.id)).toEqual([task.id]);
    expect(JSON.parse(readFileSync(file, "utf8"))[0].title).toBe("Nightly triage");
  });

  test("run now launches a thread; continue mode binds it and sends later runs", async () => {
    const { task }: any = await call.value((c) =>
      c("scheduledTasks.upsert", { ...base, threadMode: "continue", schedule: { type: "interval", everyMs: 60_000 } }),
    );
    await call.value((c) => c("scheduledTasks.runNow", { id: task.id }));
    await settle();
    expect(launched.at(-1)).toMatchObject({ projectId: "p1", title: "Nightly triage", creationSource: "server" });
    expect(launched.at(-1).initialMessage.text).toBe("Triage new issues");
    const bound: any = (await first("scheduledTasks.subscribe")).tasks.find((t: any) => t.id === task.id);
    expect(bound).toMatchObject({ threadId: "thread-1", lastRunStatus: "succeeded", runCount: 1 });
    await call.value((c) => c("scheduledTasks.runNow", { id: task.id }));
    await settle();
    expect(sent).toEqual([["thread-1", "Triage new issues"]]);
  });

  test("the timer runs due tasks and records failures", async () => {
    const { task }: any = await call.value((c) =>
      c("scheduledTasks.upsert", {
        ...base,
        threadId: "gone",
        threadMode: "continue",
        schedule: { type: "once", runAt: "2026-12-07T10:00:00Z" },
      }),
    );
    expect(task.nextRunAt).toBe("2026-12-07T10:00:00.000Z");
    await settle();
    const after: any = (await first("scheduledTasks.subscribe")).tasks.find((t: any) => t.id === task.id);
    expect(after.lastRunStatus).toBe("failed");
    expect(after.lastRunError).toContain("not found");
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeNull();
  });

  test("enable, delete, webhook tasks and unknown ids", async () => {
    const { task }: any = await call.value((c) =>
      c("scheduledTasks.upsert", { ...base, schedule: { type: "fixed_time", timeOfDay: "09:30" } }),
    );
    const disabled: any = await call.value((c) => c("scheduledTasks.setEnabled", { id: task.id, enabled: false }));
    expect(disabled.task.nextRunAt).toBeNull();
    expect(((await call.value((c) => c("scheduledTasks.delete", { id: task.id }))) as any).id).toBe(task.id);
    const missing: any = await call.value((c) => c("scheduledTasks.runNow", { id: task.id })).catch((e) => e);
    expect(missing._tag).toBe("ScheduledTaskError");
    const hook: any = await call.value((c) =>
      c("scheduledTasks.upsert", {
        ...base,
        schedule: { type: "webhook", signature: { header: "x-sig", encoding: "hex", prefix: "sha256=", secret: "s3cret" } },
      }),
    );
    expect(hook.task.blockedByPolicy).toContain("not received");
    expect(JSON.stringify(JSON.parse(readFileSync(file, "utf8")))).not.toContain("s3cret");
    const deliveries: any = await call.value((c) => c("scheduledTasks.listWebhookDeliveries", { id: hook.task.id }));
    expect(deliveries.deliveries).toEqual([]);
  });

  test("schedule arithmetic", () => {
    const monday = new Date(2026, 11, 7, 10, 0).getTime();
    expect(new Date(nextFixedTime(monday, "09:30")).getDate()).toBe(8);
    expect(new Date(nextFixedTime(monday, "11:15")).getHours()).toBe(11);
    expect(new Date(nextFixedTime(monday, "09:00", [5])).getDay()).toBe(5);
    expect(nextRun({ enabled: true, runCount: 1, schedule: { type: "once", runAt: "2026-12-08T00:00:00Z" } }, monday)).toBeNull();
    expect(nextRun({ enabled: false, schedule: { type: "interval", everyMs: 60_000 } }, monday)).toBeNull();
  });
});
