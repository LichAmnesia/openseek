// scheduledTasks.*: prompts that start or continue a thread on a schedule (every N minutes, at a
// time of day, or once). Tasks live in one JSON file beside the database; a single timer wakes
// for the earliest due task. Webhook tasks are kept but not received yet, and say so.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { ScheduledTaskError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";

type Json = Record<string, any>;

export interface ScheduledTaskOptions {
  /** The JSON file tasks are kept in. */
  file: string;
  /** Starts a thread as `orchestration.launchThread` does; resolves with its id. */
  launch: (input: Json) => Promise<{ threadId: string }>;
  /** Sends a message into an existing thread; rejects when the thread is gone. */
  send: (threadId: string, text: string) => Promise<void>;
  now?: () => number;
  timeZone?: string;
}

const WEBHOOK_BLOCKED = "Webhook requests are not received by this server yet.";
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;

/** The next local HH:MM on an allowed weekday strictly after `after`. */
export function nextFixedTime(after: number, timeOfDay: string, weekdays?: readonly number[]): number {
  const [hours, minutes] = timeOfDay.split(":").map(Number) as [number, number];
  const allowed = weekdays && weekdays.length > 0 ? new Set(weekdays) : null;
  const day = new Date(after);
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, hours, minutes, 0, 0);
    if (candidate.getTime() <= after) continue;
    if (allowed && !allowed.has(candidate.getDay())) continue;
    return candidate.getTime();
  }
  return after + 24 * 60 * 60 * 1000;
}

/** When a task next runs, from the time it was saved or last ran; null when it never will. */
export function nextRun(task: Json, from: number): number | null {
  if (!task.enabled) return null;
  const schedule = task.schedule as Json;
  switch (schedule.type) {
    case "interval":
      return from + Math.max(60_000, Number(schedule.everyMs));
    case "fixed_time":
      return nextFixedTime(from, schedule.timeOfDay, schedule.weekdays);
    case "once": {
      const at = Date.parse(schedule.runAt);
      return task.runCount > 0 || !Number.isFinite(at) ? null : at;
    }
    default:
      return null;
  }
}

export function createScheduledTasks(options: ScheduledTaskOptions) {
  const now = options.now ?? Date.now;
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tasks = new Map<string, Json>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (existsSync(options.file)) {
    try {
      for (const task of JSON.parse(readFileSync(options.file, "utf8")) as Json[]) {
        if (task.lastRunStatus === "running") task.lastRunStatus = "failed";
        tasks.set(task.id, task);
      }
    } catch {
      // An unreadable file starts empty; the next save replaces it.
    }
  }

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const list = () => [...tasks.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  const persist = () => {
    const temp = `${options.file}.tmp`;
    writeFileSync(temp, JSON.stringify(list(), null, 2));
    renameSync(temp, options.file);
  };

  const changed = () => {
    persist();
    schedule();
    for (const listener of listeners) listener();
  };

  const find = (id: string) => {
    const task = tasks.get(id);
    if (!task) throw new ScheduledTaskError({ message: `Scheduled task ${id} not found.`, taskId: id as never });
    return task;
  };

  const view = (task: Json) => ({
    ...task,
    ...(task.schedule.type === "webhook" ? { blockedByPolicy: WEBHOOK_BLOCKED } : {}),
  });

  const run = async (task: Json) => {
    const startedAt = now();
    task.lastRunAt = iso(startedAt);
    task.lastRunStatus = "running";
    task.lastRunError = null;
    task.runCount += 1;
    task.nextRunAt = iso(nextRun(task, startedAt));
    changed();
    try {
      const mode = task.threadMode ?? (task.threadId === null ? "new_thread" : "continue");
      if (mode !== "new_thread" && task.threadId) {
        await options.send(task.threadId, task.prompt);
      } else {
        const launched = await options.launch({
          commandId: crypto.randomUUID(),
          creationSource: "server",
          projectId: task.projectId,
          title: task.title,
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          workspaceStrategy: task.workspaceStrategy,
          initialMessage: { text: task.prompt, attachments: [] },
        });
        if (mode !== "new_thread") task.threadId = launched.threadId;
      }
      task.lastRunStatus = "succeeded";
    } catch (error) {
      task.lastRunStatus = "failed";
      task.lastRunError = error instanceof Error ? error.message : String(error);
    }
    if (task.schedule.type === "once") task.enabled = false;
    if (tasks.get(task.id) === task) changed();
  };

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    let earliest: number | null = null;
    for (const task of tasks.values()) {
      if (!task.enabled || task.nextRunAt === null || task.lastRunStatus === "running") continue;
      const at = Date.parse(task.nextRunAt);
      if (earliest === null || at < earliest) earliest = at;
    }
    if (earliest === null) return;
    timer = setTimeout(tick, Math.min(MAX_TIMER_MS, Math.max(0, earliest - now())));
    (timer as { unref?: () => void }).unref?.();
  }

  function tick() {
    timer = null;
    const due = [...tasks.values()].filter(
      (task) =>
        task.enabled &&
        task.nextRunAt !== null &&
        task.lastRunStatus !== "running" &&
        Date.parse(task.nextRunAt) <= now(),
    );
    if (due.length === 0) schedule();
    for (const task of due) void run(task);
  }

  const upsert = (input: Json) => {
    const existing = input.id ? tasks.get(input.id) : undefined;
    if (input.requireExisting && !existing) {
      throw new ScheduledTaskError({ message: "This task was deleted.", taskId: input.id });
    }
    const stamp = now();
    const schedule = { ...(input.schedule as Json) };
    if (schedule.type === "webhook") {
      // Secrets are never stored: the endpoint is not served, so there is nothing to check them against.
      const signature = schedule.signature
        ? { header: schedule.signature.header, encoding: schedule.signature.encoding, prefix: schedule.signature.prefix }
        : null;
      schedule.signature = signature;
    }
    const threadId = input.unbindThread ? null : (input.threadId ?? existing?.threadId ?? null);
    const task: Json = {
      id: existing?.id ?? input.id ?? `task-${crypto.randomUUID()}`,
      title: input.title,
      prompt: input.prompt,
      enabled: input.enabled,
      schedule,
      projectId: input.projectId,
      threadId,
      threadMode: input.threadMode ?? existing?.threadMode ?? (threadId === null ? "new_thread" : "continue"),
      workspaceStrategy: input.workspaceStrategy,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      createdBy: existing?.createdBy ?? input.createdBy ?? "user",
      creationSource: existing?.creationSource ?? input.creationSource ?? "web",
      createdAt: existing?.createdAt ?? new Date(stamp).toISOString(),
      updatedAt: new Date(stamp).toISOString(),
      nextRunAt: null,
      lastRunAt: existing?.lastRunAt ?? null,
      lastRunStatus: existing?.lastRunStatus ?? "never",
      lastRunError: existing?.lastRunError ?? null,
      runCount: existing?.runCount ?? 0,
    };
    task.nextRunAt = iso(nextRun(task, stamp));
    tasks.set(task.id, task);
    changed();
    return { task: view(task) };
  };

  const handlers: PlainHandlers = {
    "scheduledTasks.subscribe": (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        const send = () => push({ tasks: list().map(view), timeZone });
        send();
        listeners.add(send);
        return () => listeners.delete(send);
      }),
    "scheduledTasks.upsert": async (payload) => upsert(payload as Json),
    "scheduledTasks.setEnabled": async (payload) => {
      const { id, enabled } = payload as { id: string; enabled: boolean };
      const task = find(id);
      task.enabled = enabled;
      task.updatedAt = new Date(now()).toISOString();
      task.nextRunAt = iso(nextRun(task, now()));
      changed();
      return { task: view(task) };
    },
    "scheduledTasks.delete": async (payload) => {
      const { id } = payload as { id: string };
      find(id);
      tasks.delete(id);
      changed();
      return { id };
    },
    "scheduledTasks.runNow": async (payload) => {
      const task = find((payload as { id: string }).id);
      if (task.lastRunStatus === "running") {
        throw new ScheduledTaskError({ message: "This task is already running.", taskId: task.id });
      }
      if (task.schedule.type === "webhook") {
        throw new ScheduledTaskError({ message: WEBHOOK_BLOCKED, taskId: task.id });
      }
      void run(task);
      return { task: view(task) };
    },
    "scheduledTasks.rotateWebhookToken": async (payload) => {
      const task = find((payload as { id: string }).id);
      throw new ScheduledTaskError({ message: WEBHOOK_BLOCKED, taskId: task.id });
    },
    "scheduledTasks.listWebhookDeliveries": async (payload) => {
      find((payload as { id: string }).id);
      return { deliveries: [] };
    },
    "scheduledTasks.getWebhookDelivery": async (payload) => {
      const { id, deliveryId } = payload as { id: string; deliveryId: string };
      throw new ScheduledTaskError({ message: `No webhook delivery ${deliveryId}.`, taskId: id as never });
    },
  };

  schedule();
  return {
    handlers,
    stop: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
