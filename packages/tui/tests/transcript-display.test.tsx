/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { testRender } from "@opentui/solid";
import { App } from "../src/App.tsx";
import { parseSlashCommand } from "../src/slash-command.ts";
import { DEFAULT_DISPLAY, rowTimestamp, stampRows, visibleRows } from "../src/transcript-display.ts";
import type { ScrollTarget, TranscriptDisplay, TranscriptMessage, TuiActions, TuiStatus } from "../src/types.ts";

const ROWS: TranscriptMessage[] = [
  { id: "u", kind: "user", text: "the question", ts: Date.UTC(2026, 0, 1, 12, 0, 0) },
  { id: "t", kind: "assistant-thinking", text: "the reasoning" },
  { id: "c", kind: "tool-call", toolName: "the_tool", args: {}, toolCallId: "x" },
  { id: "r", kind: "tool-result", result: { kind: "text", text: "the result" }, toolCallId: "x" },
  { id: "a", kind: "assistant-text", text: "the answer", ts: Date.UTC(2026, 0, 1, 12, 0, 5) },
];

const ids = (rows: TranscriptMessage[]): string[] => rows.map((r) => r.id);

test("visibleRows hides by kind and returns the same array when nothing is hidden", () => {
  expect(visibleRows(ROWS, DEFAULT_DISPLAY)).toBe(ROWS);
  expect(ids(visibleRows(ROWS, { ...DEFAULT_DISPLAY, thinking: false }))).toEqual(["u", "c", "r", "a"]);
  expect(ids(visibleRows(ROWS, { ...DEFAULT_DISPLAY, details: false }))).toEqual(["u", "t", "a"]);
});

test("rowTimestamp only applies to conversation rows, and only when enabled", () => {
  const on = { ...DEFAULT_DISPLAY, timestamps: true };
  expect(rowTimestamp(ROWS[0] as TranscriptMessage, DEFAULT_DISPLAY)).toBeNull();
  expect(rowTimestamp(ROWS[0] as TranscriptMessage, on)).toMatch(/^\d\d:\d\d:\d\d$/);
  expect(rowTimestamp(ROWS[2] as TranscriptMessage, on)).toBeNull();
});

test("stampRows stamps only the new tail and never rewrites existing times", () => {
  const rows: TranscriptMessage[] = [
    { id: "1", kind: "system", text: "a", ts: 5 },
    { id: "2", kind: "system", text: "b" },
    { id: "3", kind: "system", text: "c" },
  ];
  const out = stampRows(rows, 9);
  expect(out.map((r) => r.ts)).toEqual([5, 9, 9]);
  expect(out[0]).toBe(rows[0] as TranscriptMessage);
  expect(rows[1]?.ts).toBeUndefined();
  expect(stampRows(out, 10)).toBe(out);
});

async function renderApp(initial: TranscriptDisplay, rows: TranscriptMessage[] = ROWS, height = 16) {
  const [messages] = createSignal(rows);
  const [status] = createSignal<TuiStatus>("idle");
  const [currentInput] = createSignal("");
  const [display, setDisplay] = createSignal(initial);
  const [scrollTarget, setScrollTarget] = createSignal<ScrollTarget | null>(null);
  const actions: TuiActions = { onSubmit: () => {}, onCancel: () => {}, onExit: async () => {} };
  const setup = await testRender(
    () => (
      <App
        state={{ messages, status, currentInput, display, scrollTarget }}
        actions={actions}
        provider="p"
        model="m"
        mode="agent"
        splashMs={0}
      />
    ),
    { width: 80, height },
  );
  // The first frame can precede sticky-scroll settling; assert on a settled one.
  await setup.renderOnce();
  await setup.renderOnce();
  return { setup, setDisplay, setScrollTarget };
}

test("the toggles change what the transcript renders", async () => {
  const { setup, setDisplay } = await renderApp(DEFAULT_DISPLAY);
  let frame = setup.captureCharFrame();
  expect(frame).toContain("the reasoning");
  expect(frame).toContain("the_tool");
  expect(frame).toContain("the question");

  setDisplay({ thinking: false, details: false, timestamps: true });
  await setup.renderOnce();
  await setup.renderOnce();
  frame = setup.captureCharFrame();
  expect(frame).not.toContain("the reasoning");
  expect(frame).not.toContain("the_tool");
  expect(frame).toContain("the question");
  expect(frame).toMatch(/\d\d:\d\d:\d\d/);
});

test("a scroll target brings an off-screen row into view", async () => {
  const rows: TranscriptMessage[] = Array.from({ length: 60 }, (_, i) => ({
    id: `row${i}`,
    kind: "system",
    text: `line number ${i}`,
  }));
  const { setup, setScrollTarget } = await renderApp(DEFAULT_DISPLAY, rows, 12);
  expect(setup.captureCharFrame()).not.toMatch(/line number 3\b/);

  setScrollTarget({ rowId: "row3", nonce: 1 });
  await setup.renderOnce();
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toMatch(/line number 3\b/);
});

test("OpenCode's /models and /q go through the built-in paths", () => {
  expect(parseSlashCommand("/models")?.type).toBe("model");
  expect(parseSlashCommand("/q")?.type).toBe("quit");
});
