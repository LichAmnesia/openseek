import { describe, expect, test } from "bun:test";

import type { RpcCall } from "../../src/mcp/server.ts";
import {
  feedbackTools,
  previewControlTools,
  type ThemeDefaultsPatch,
  themeTools,
  toolSearchTools,
} from "../../src/mcp/toolkits/misc.ts";
import { projectTools } from "../../src/mcp/toolkits/project.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { SettingsStore } from "../../src/rpc/settings.ts";
import { callerAs, toolClient } from "./toolkitHarness.ts";

const info = { environmentId: "env-test", label: "Test", serverVersion: "0.0.0", cwd: "/tmp" };

function settingsRpc() {
  const handlers = bootHandlers(info, () => [], new SettingsStore());
  const rpc: RpcCall = async <T>(method: string, payload: unknown) =>
    (await (handlers[method] as (p: unknown, c: { signal: AbortSignal }) => Promise<unknown>)(payload, {
      signal: AbortSignal.timeout(5_000),
    })) as T;
  return rpc;
}

describe("openseek_theme_*", () => {
  test("read lists the built-in themes and the guide", async () => {
    const client = toolClient(themeTools({ rpc: settingsRpc(), caller: callerAs() }));
    const read = await client.call("openseek_theme_read");
    expect(read.isError).toBe(false);
    expect(read.structuredContent).toMatchObject({ current: "", published: [] });
    expect(read.structuredContent?.builtIn).toContain("t3-code");
    expect(String(read.structuredContent?.guide)).toContain("Themes restyle OpenSeek");
    expect(await client.errorText("openseek_theme_read", { themeId: "mine" })).toContain("not a published theme");
  });

  test("set saves theme defaults with set times; the stock theme is empty", async () => {
    const saved: ThemeDefaultsPatch[] = [];
    const client = toolClient(
      themeTools({ rpc: settingsRpc(), caller: callerAs(), setThemeDefaults: (patch) => void saved.push(patch) }),
    );
    const set = await client.call("openseek_theme_set", { themeId: "grove", appearance: "dark" });
    expect(set.structuredContent).toEqual({ themeId: "grove", appearance: "dark", published: false });
    expect(saved[0]).toMatchObject({ defaultTheme: "grove", defaultAppearance: "dark" });
    expect(saved[0]?.defaultThemeSetAt).toBe(saved[0]?.defaultAppearanceSetAt);
    await client.call("openseek_theme_set", { themeId: "t3-code" });
    expect(saved[1]).toMatchObject({ defaultTheme: "" });
    expect(saved[1]).not.toHaveProperty("defaultAppearance");

    expect(await client.errorText("openseek_theme_set", {})).toBe(
      "Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.",
    );
    expect(await client.errorText("openseek_theme_set", { themeId: "unknown" })).toContain(
      "not a built-in or published theme",
    );
    expect(
      await client.errorText("openseek_theme_set", {
        themeId: "mine",
        theme: { name: "Mine", appearance: "dark", canvas: "#000000", accent: "#ff0000" },
      }),
    ).toContain("cannot publish custom themes");
  });

  test("set fails as unsupported without a settings writer, and needs full access", async () => {
    const unsupported = toolClient(themeTools({ rpc: settingsRpc(), caller: callerAs() }));
    expect(await unsupported.errorText("openseek_theme_set", { appearance: "light" })).toContain(
      "cannot change its default theme",
    );
    const limited = toolClient(
      themeTools({ rpc: settingsRpc(), caller: callerAs({ runtimeMode: "auto-accept-edits" }), setThemeDefaults: () => {} }),
    );
    expect(await limited.errorText("openseek_theme_set", { appearance: "light" })).toContain("full-access/default");
  });
});

describe("openseek_feedback", () => {
  const report = { kind: "bug", subject: "html_render", expected: "a frame", actual: "nothing", workaround: "" };

  test("fails as unsupported without a feedback service", async () => {
    const client = toolClient(feedbackTools());
    expect(await client.errorText("openseek_feedback", report)).toContain("cannot take agent feedback");
  });

  test("passes the report with its defaults to a service", async () => {
    const client = toolClient(
      feedbackTools({ submit: async (input) => ({ status: "awaiting_approval", note: JSON.stringify(input) }) }),
    );
    const result = await client.call("openseek_feedback", report);
    expect(JSON.parse(String(result.structuredContent?.note))).toMatchObject({ userRequested: false, turns: 1 });
  });
});

describe("openseek_preview_*", () => {
  const tab = (tabId: string) => ({ tabId, threadId: "thread-1", runtime: "server", url: "about:blank" });

  test("lists this thread's tabs a page at a time and closes one", async () => {
    let tabs = [tab("a"), tab("b"), tab("c")];
    const closed: Array<{ threadId: string; tabId: string }> = [];
    const client = toolClient(
      previewControlTools({
        list: (threadId) => ({
          sessions: tabs.filter((entry) => entry.threadId === threadId),
          serverEpoch: "epoch",
          revision: 3,
        }),
        close: (input) => {
          closed.push(input);
          tabs = tabs.filter((entry) => entry.tabId !== input.tabId);
        },
      }),
    );
    const page = await client.call("openseek_preview_list", { limit: 2 });
    expect(page.structuredContent).toMatchObject({ serverEpoch: "epoch", revision: 3, nextCursor: 2 });
    expect((page.structuredContent?.sessions as unknown[]).length).toBe(2);
    expect((await client.call("openseek_preview_close", { tabId: "b" })).structuredContent).toEqual({});
    expect(closed).toEqual([{ threadId: "thread-1", tabId: "b" }]);
    expect(await client.errorText("openseek_preview_close", { tabId: "b" })).toContain("no preview tab b");
  });

  test("is off when the preview capability is off", async () => {
    const client = toolClient(
      previewControlTools({ list: () => ({ sessions: [], serverEpoch: "e", revision: 0 }), close: () => {} }),
      { enabled: (capability) => capability !== "preview" },
    );
    expect(await client.errorText("openseek_preview_list")).toContain("turned off");
  });
});

describe("tool_search", () => {
  test("ranks exact names, then name matches, then descriptions, among enabled tools", async () => {
    const projects = projectTools({
      rpc: settingsRpc(),
      listProjects: () => [],
      caller: callerAs(),
      isScratchProject: () => false,
    });
    const previews = previewControlTools({
      list: () => ({ sessions: [], serverEpoch: "e", revision: 0 }),
      close: () => {},
    });
    let all = [...projects, ...previews];
    const search = toolSearchTools({ tools: () => all, enabled: (tool) => tool.capability !== "preview" });
    all = [...all, ...search];
    const client = toolClient(all);
    const exact = await client.call("tool_search", { query: "openseek_project_clone" });
    const names = (exact.structuredContent?.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names[0]).toBe("openseek_project_clone");
    expect(names).not.toContain("tool_search");

    const byPurpose = await client.call("tool_search", { query: "repository" });
    expect((byPurpose.structuredContent?.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
      "openseek_project_clone",
    ]);
    const hidden = await client.call("tool_search", { query: "preview" });
    expect((hidden.structuredContent?.tools as unknown[]).length).toBe(0);
  });
});
