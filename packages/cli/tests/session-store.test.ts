import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionToMarkdown } from "../src/session-markdown.ts";
import { createSessionStore, newSessionId, type StoredSession } from "../src/session-store.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openseek-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const session = (id: string, over: Partial<StoredSession> = {}): StoredSession => ({
  id,
  title: id,
  cwd: "/p",
  provider: "x",
  model: "y",
  createdAt: 1,
  updatedAt: 1,
  wire: [],
  rows: [],
  ...over,
});

test("save + load round trip, leaving no temp files behind", () => {
  const store = createSessionStore(dir);
  store.save(session("a", { title: "hello" }));
  expect(store.load("a")?.title).toBe("hello");
  expect(readdirSync(dir)).toEqual(["a.json"]);
});

test("load rejects ids that could escape the directory", () => {
  const store = createSessionStore(dir);
  expect(store.load("../../etc/passwd")).toBeNull();
  expect(store.load("missing")).toBeNull();
});

test("list filters by cwd, sorts newest first, respects the limit, skips corrupt files", () => {
  const store = createSessionStore(dir);
  store.save(session("old", { updatedAt: 1 }));
  store.save(session("new", { updatedAt: 3 }));
  store.save(session("mid", { updatedAt: 2 }));
  store.save(session("elsewhere", { cwd: "/q", updatedAt: 9 }));
  writeFileSync(join(dir, "broken.json"), "{not json");
  expect(store.list("/p").map((s) => s.id)).toEqual(["new", "mid", "old"]);
  expect(store.list("/p", 2).length).toBe(2);
});

test("list on a missing directory is empty", () => {
  expect(createSessionStore(join(dir, "nope")).list("/p")).toEqual([]);
});

test("session ids sort by time and are filename-safe", () => {
  const a = newSessionId(new Date(2026, 0, 2, 3, 4, 5));
  const b = newSessionId(new Date(2026, 0, 2, 3, 4, 6));
  expect(a < b).toBe(true);
  expect(a).toMatch(/^260102-030405-[a-z0-9]{4}$/);
});

const ROWS = [
  { id: "1", kind: "user", text: "question" },
  { id: "2", kind: "assistant-thinking", text: "pondering" },
  { id: "3", kind: "tool-call", toolName: "read", args: { path: "a" }, toolCallId: "c" },
  { id: "4", kind: "tool-result", toolName: "read", result: { kind: "text", text: "contents" }, toolCallId: "c" },
  { id: "5", kind: "assistant-text", text: "answer" },
  { id: "6", kind: "system", text: "internal note" },
  { id: "7", kind: "error", text: "boom" },
  { id: "8", kind: "cancelled" },
] as const;
const META = { title: "T", id: "sid", provider: "p", model: "m" };

test("markdown has the conversation and leaves out internal rows", () => {
  const md = sessionToMarkdown([...ROWS], { ...META, thinking: false, details: false });
  expect(md).toContain("# T");
  expect(md).toContain("question");
  expect(md).toContain("answer");
  expect(md).toContain("Error: boom");
  expect(md).toContain("cancelled");
  expect(md).not.toContain("internal note");
  expect(md).not.toContain("pondering");
  expect(md).not.toContain("**Tool:**");
});

test("markdown follows the /thinking and /details toggles", () => {
  const md = sessionToMarkdown([...ROWS], { ...META, thinking: true, details: true });
  expect(md).toContain("pondering");
  expect(md).toContain("**Tool:** `read(");
});
