import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTaskStore } from "@openseek/tool";
import { createApp } from "../src/app.ts";
import { mockAgent, reply } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "osk-threads-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("threads survive an app restart (C14)", async () => {
  const db = join(dir, "threads.sqlite");
  const taskStore = openTaskStore(":memory:");
  const { agent } = mockAgent([reply("hi back")]);
  const a = createApp({ taskStore, threadsDb: db, agent }, { taskStore, idGen: () => "th_persist_1" });
  await a.fetch(new Request("http://localhost/v1/threads", { method: "POST" }));
  const res = await a.fetch(
    new Request("http://localhost/v1/threads/th_persist_1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
  );
  await res.text();

  const b = createApp({ taskStore, threadsDb: db }, { taskStore });
  const got = await b.fetch(new Request("http://localhost/v1/threads/th_persist_1"));
  expect(got.status).toBe(200);
  const body = (await got.json()) as { messages: Array<{ role: string; text: string }> };
  expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(body.messages.map((m) => m.text)).toEqual(["hello", "hi back"]);
});
