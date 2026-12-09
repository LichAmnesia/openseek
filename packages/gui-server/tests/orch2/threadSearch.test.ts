import { afterAll, describe, expect, test } from "bun:test";

import { OrchStore, type ProjectDoc, type ThreadDoc } from "../../src/orch2/store.ts";
import { searchThread } from "../../src/orch2/threadFind.ts";
import { buildSearchSnippet, searchThreads } from "../../src/orch2/threadSearch.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { rpc } from "../rpc/harness.ts";

const store = new OrchStore();
const at = "2026-12-01T10:00:00.000Z";
store.projects.set("p1", { id: "p1", title: "Demo", workspaceRoot: "/tmp/demo", deletedAt: null } as unknown as ProjectDoc);

function thread(id: string, messages: Array<[role: "user" | "assistant", text: string]>, extra: Partial<ThreadDoc> = {}) {
  store.threads.set(id, {
    id,
    projectId: "p1",
    title: id,
    createdBy: "user",
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    runs: [],
    items: messages.map(([role, text], index) => ({
      id: `${id}-item-${index}`,
      messageId: `${id}-msg-${index}`,
      type: role === "user" ? "user_message" : "assistant_message",
      text,
      startedAt: at,
      updatedAt: at,
    })),
    ...extra,
  } as unknown as ThreadDoc);
}

thread("t-rust", [
  ["user", "Port the parser to rust please"],
  ["assistant", "Done: the [rust parser](https://example.com/x) now builds."],
  ["assistant", "More rust work."],
]);
thread("t-trust", [["user", "Do you trust this config?"]]);
thread("t-archived", [["user", "rust in an archived thread"]], { archivedAt: at });
thread("t-other", [["user", "nothing to see"]]);

describe("searchThreads", () => {
  test("returns one row per matching thread, whole words first, archived left out", () => {
    const { matches } = searchThreads(store, { query: "rust" });
    expect(matches.map((m) => m.threadId)).toEqual(["t-rust", "t-trust"]);
    const [top] = matches;
    expect(top!.source).toBe("user");
    expect(top!.hits).toBe(3);
    expect(top!.snippet).toContain("rust");
  });

  test("matches links by their text and honors project scope and titlesOnly", () => {
    expect(searchThreads(store, { query: "example.com" }).matches).toEqual([]);
    expect(searchThreads(store, { query: "rust", projectIds: ["nope"] }).matches).toEqual([]);
    expect(searchThreads(store, { query: "rust", titlesOnly: true }).matches).toEqual([]);
  });

  test("snippets cut long text with ellipses", () => {
    const text = `${"lorem ".repeat(30)}needle ${"ipsum ".repeat(60)}`;
    const snippet = buildSearchSnippet(text, text.indexOf("needle"));
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(240);
  });
});

describe("searchThread (Find in a thread)", () => {
  test("counts occurrences per message and walks them with offset", () => {
    const first = searchThread(store, { threadId: "t-rust", query: "rust" });
    expect(first.totalMatches).toBe(3);
    expect(first.match).toEqual({ entryId: "t-rust-msg-0", runId: null, occurrence: 0 });
    expect(first.navigation.map((entry) => entry.entryId)).toEqual(["t-rust-msg-0", "t-rust-msg-1", "t-rust-msg-2"]);
    const next = searchThread(store, { threadId: "t-rust", query: "rust", start: { entryId: "t-rust-msg-0", occurrence: 0 }, offset: 1 });
    expect(next.activeIndex).toBe(1);
    expect(next.match?.entryId).toBe("t-rust-msg-1");
    const wrapped = searchThread(store, { threadId: "t-rust", query: "rust", offset: -1 });
    expect(wrapped.match?.entryId).toBe("t-rust-msg-2");
  });

  test("no match and unknown threads", () => {
    expect(searchThread(store, { threadId: "t-other", query: "rust" })).toMatchObject({ totalMatches: 0, match: null });
    expect(() => searchThread(store, { threadId: "missing", query: "rust" })).toThrow();
  });
});

describe("orchestration.searchThreads over the wire", () => {
  const info = { environmentId: "env-search", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
  const server = startUpstreamServer({
    host: "127.0.0.1",
    port: 0,
    info,
    handlers: {
      ...bootHandlers(info),
      "orchestration.searchThreads": async (payload: never) => searchThreads(store, payload),
      "orchestration.searchThread": async (payload: never) => searchThread(store, payload),
    },
  });
  afterAll(() => server.stop(true));

  test("encodes the matches as the contract's result", async () => {
    const result: any = await rpc(server.port!).value((c) => c("orchestration.searchThreads", { query: "rust" } as never));
    expect(result.matches[0].threadId).toBe("t-rust");
    expect(result.matches[0].messageCreatedAt).toBe(at);
    const found: any = await rpc(server.port!).value((c) =>
      c("orchestration.searchThread", { threadId: "t-rust", query: "rust" } as never),
    );
    expect(found.totalMatches).toBe(3);
  });
});
