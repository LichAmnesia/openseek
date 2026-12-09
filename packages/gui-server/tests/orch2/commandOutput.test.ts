import { describe, expect, test } from "bun:test";

import { CommandOutputHub, type CommandItemState } from "../../src/orch2/commandOutput.ts";

const target = { threadId: "t1", itemId: "i1" };

describe("CommandOutputHub", () => {
  test("streams the tail, appends, then the settled output", async () => {
    let state: CommandItemState = { running: true };
    const hub = new CommandOutputHub(() => state);
    hub.append(target, "one\n");
    const controller = new AbortController();
    const frames: unknown[] = [];
    const reading = (async () => {
      for await (const frame of hub.subscribe(target, controller.signal)) frames.push(frame);
    })();
    await Bun.sleep(20);
    hub.append(target, "two\n");
    await Bun.sleep(150);
    state = { running: false, output: "one\ntwo\ndone\n" };
    hub.finish(target);
    await reading;
    expect(frames[0]).toMatchObject({ kind: "replace", running: true });
    expect(String((frames[0] as { text: string }).text)).toContain("one");
    expect(frames[1]).toEqual({ kind: "append", text: "two\n", truncated: false, running: true });
    expect(frames.at(-1)).toMatchObject({ kind: "replace", running: false });
    expect(String((frames.at(-1) as { text: string }).text)).toContain("done");
  });

  test("a settled command answers once and ends; abort ends a live one", async () => {
    const settled = new CommandOutputHub(() => ({ running: false, output: "ok" }));
    const frames = [];
    for await (const frame of settled.subscribe(target, new AbortController().signal)) frames.push(frame);
    expect(frames).toEqual([{ kind: "replace", text: "ok", truncated: false, running: false }]);

    const live = new CommandOutputHub(() => ({ running: true }));
    const controller = new AbortController();
    const seen: unknown[] = [];
    const reading = (async () => {
      for await (const frame of live.subscribe(target, controller.signal)) seen.push(frame);
    })();
    await Bun.sleep(20);
    controller.abort();
    await reading;
    expect(seen).toEqual([{ kind: "replace", text: "", truncated: false, running: true }]);
  });
});
