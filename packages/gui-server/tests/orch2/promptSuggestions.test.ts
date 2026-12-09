import { describe, expect, test } from "bun:test";
import { cleanSuggestion, PromptSuggestions } from "../../src/orch2/promptSuggestions.ts";

const doc = (items: Array<Record<string, unknown>>) => ({ id: "t1", items }) as never;
const run = (id: string, status: string) => ({ id, status }) as never;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("prompt suggestions", () => {
  test("a finished run gets a suggestion; the next run clears it", async () => {
    const prompts: string[] = [];
    let enabled = true;
    const suggestions = new PromptSuggestions({
      enabled: () => enabled,
      complete: async (prompt) => {
        prompts.push(prompt);
        return '"Now add tests for it"\n';
      },
      live: () => true,
    });
    const seen: unknown[] = [];
    suggestions.subscribe("t1", (s) => seen.push(s));
    const thread = doc([
      { type: "user_message", text: "Write a parser" },
      { type: "assistant_message", text: "Done: parser.ts" },
    ]);
    suggestions.observe(thread, run("r1", "completed"), "finished");
    await tick();
    expect(prompts[0]).toContain("User: Write a parser");
    expect(prompts[0]).toContain("Assistant: Done: parser.ts");
    expect(seen).toEqual([null, { runId: "r1", text: "Now add tests for it" }]);
    suggestions.observe(thread, run("r2", "running"), "started");
    expect(seen.at(-1)).toBeNull();

    // Off, failed runs and deleted threads give nothing.
    enabled = false;
    suggestions.observe(thread, run("r2", "completed"), "finished");
    enabled = true;
    suggestions.observe(thread, run("r3", "failed"), "finished");
    await tick();
    expect(seen.at(-1)).toBeNull();
    expect(prompts).toHaveLength(1);
  });

  test("a run started while sampling drops the late suggestion", async () => {
    let release: (text: string) => void = () => {};
    const suggestions = new PromptSuggestions({
      enabled: () => true,
      complete: () => new Promise((resolve) => (release = resolve)),
      live: () => true,
    });
    const thread = doc([{ type: "user_message", text: "hi" }]);
    suggestions.observe(thread, run("r1", "completed"), "finished");
    suggestions.observe(thread, run("r2", "running"), "started");
    release("late");
    await tick();
    expect(suggestions.get("t1")).toBeNull();
  });

  test("cleaning drops empty, 'none' and attachment repeats", () => {
    expect(cleanSuggestion("User: run the tests", "", false)).toBe("run the tests");
    expect(cleanSuggestion("  ", "", false)).toBeNull();
    expect(cleanSuggestion("None.", "", false)).toBeNull();
    expect(cleanSuggestion("Describe this image", "describe this image", true)).toBeNull();
    expect(cleanSuggestion("Describe this image", "describe this image", false)).toBe("Describe this image");
  });
});
