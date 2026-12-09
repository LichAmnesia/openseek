/** @jsxImportSource @opentui/solid */

// Regression: answering a tool approval with y / n / Esc must NOT also type
// that key into the focused composer. App-level useKeyboard runs before the
// input renderable; an early `return` alone does not stop the input from
// receiving the key — the handler has to preventDefault().

import { expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { testRender } from "@opentui/solid";
import { App } from "../src/App.tsx";
import type { ToolApprovalState, TranscriptMessage, TuiStatus } from "../src/types.ts";

async function setupWithApproval() {
  const [messages] = createSignal<TranscriptMessage[]>([]);
  const [status] = createSignal<TuiStatus>("streaming");
  const [currentInput, setCurrentInput] = createSignal("");
  const [approval, setApproval] = createSignal<ToolApprovalState | null>({
    id: "a1",
    toolName: "write",
    args: { path: "x.txt" },
    permission: "ask",
  });
  const decisions: boolean[] = [];
  const typed: string[] = [];
  const setup = await testRender(
    () => (
      <App
        state={{ messages, status, currentInput, approval }}
        actions={{
          onSubmit: () => {},
          onCancel: () => {},
          onExit: async () => {},
          onInputChange: (t: string) => {
            typed.push(t);
            setCurrentInput(t);
          },
          onApprovalDecision: (ok: boolean) => {
            decisions.push(ok);
            setApproval(null);
          },
        }}
        provider="custom"
        model="m"
        mode="agent"
        splashMs={0}
      />
    ),
    { width: 80, height: 16 },
  );
  await setup.renderOnce();
  return { setup, decisions, typed, currentInput };
}

for (const key of ["n", "y"]) {
  test(`approval key '${key}' decides and does not leak into the composer`, async () => {
    const { setup, decisions, typed, currentInput } = await setupWithApproval();
    setup.mockInput.pressKey(key);
    await setup.renderOnce();
    expect(decisions).toEqual([key === "y"]);
    expect(typed.join("")).not.toContain(key);
    expect(currentInput()).toBe("");
  });
}

test("without a pending approval, 'n' types normally", async () => {
  const { setup, typed } = await setupWithApproval();
  setup.mockInput.pressKey("y"); // resolve the approval first
  await setup.renderOnce();
  setup.mockInput.pressKey("n");
  await setup.renderOnce();
  expect(typed.at(-1)).toBe("n");
});

test("vim normal-mode 'i' switches to insert without typing 'i'", async () => {
  const [messages] = createSignal<TranscriptMessage[]>([]);
  const [status] = createSignal<TuiStatus>("idle");
  const [currentInput, setCurrentInput] = createSignal("");
  const [vimEnabled] = createSignal(true);
  const [vimSubMode, setVimSubMode] = createSignal<"insert" | "normal">("normal");
  const typed: string[] = [];
  const setup = await testRender(
    () => (
      <App
        state={{ messages, status, currentInput, vimEnabled, vimSubMode }}
        actions={{
          onSubmit: () => {},
          onCancel: () => {},
          onExit: async () => {},
          onInputChange: (t: string) => {
            typed.push(t);
            setCurrentInput(t);
          },
          onVimSubModeChange: (m: "insert" | "normal") => setVimSubMode(m),
        }}
        provider="custom"
        model="m"
        mode="agent"
        splashMs={0}
      />
    ),
    { width: 80, height: 16 },
  );
  await setup.renderOnce();
  setup.mockInput.pressKey("i");
  await setup.renderOnce();
  expect(vimSubMode()).toBe("insert");
  expect(typed.join("")).not.toContain("i");
});
