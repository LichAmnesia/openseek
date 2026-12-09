import { test, expect } from "bun:test";
import { builtinCommands, createRegistry, defaultRegistry, type Command } from "../src/index.ts";

const TOTAL = 66;

test(`builtinCommands.length === ${TOTAL}`, () => {
  expect(builtinCommands.length).toBe(TOTAL);
});

test("all command names and aliases are unique", () => {
  const names = builtinCommands.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
  expect(new Set(names).size).toBe(names.length);
});

test(`defaultRegistry returns ${TOTAL} entries, aliases excluded`, () => {
  expect(defaultRegistry().size()).toBe(TOTAL);
});

test("every built-in command is real", () => {
  expect(builtinCommands.filter((c) => c.isStub).map((c) => c.name)).toEqual([]);
});

test("registry resolves aliases to the same command", () => {
  const reg = defaultRegistry();
  for (const [alias, name] of [
    ["resume", "sessions"],
    ["continue", "sessions"],
    ["summarize", "compact"],
    ["quit", "exit"],
    ["q", "exit"],
    ["models", "model"],
    ["themes", "theme"],
    ["mcps", "mcp"],
    ["org", "account"],
    ["toggle-thinking", "thinking"],
    ["toggle-timestamps", "timestamps"],
  ] as const) {
    expect(reg.has(alias)).toBe(true);
    expect(reg.get(alias)).toBe(reg.get(name));
  }
  expect(reg.names()).not.toContain("resume");
});

test("registry rejects an alias that collides with a command", () => {
  const base: Omit<Command, "name"> = {
    description: "d",
    category: "session",
    isStub: false,
    handle: async () => ({ kind: "text", payload: {} }),
  };
  expect(() =>
    createRegistry([
      { ...base, name: "a" },
      { ...base, name: "b", aliases: ["a"] },
    ]),
  ).toThrow("already registered");
});

test("every category still has a command", () => {
  const seen = new Set(builtinCommands.map((c) => c.category));
  for (const cat of ["session", "config", "auth", "tools", "git", "agent", "skills", "diagnostics", "ide", "advanced"]) {
    expect(seen.has(cat as never)).toBe(true);
  }
});
