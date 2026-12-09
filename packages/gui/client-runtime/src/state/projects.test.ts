// Adapted from pingdotgg/t3code packages/client-runtime/src/state/projects.test.ts@962ed9cb (MIT). See NOTICE.
import { describe, expect, it } from "vite-plus/test";

import { inferProjectTitleFromPath, resolveProjectPathForDispatch } from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });

  it("treats an absolute path typed after the prefilled ~/ as that absolute path", () => {
    expect(resolveProjectPathForDispatch("~//private/tmp/storefront/", null, "MacIntel")).toBe(
      "/private/tmp/storefront",
    );
    expect(resolveProjectPathForDispatch("~///srv/app/../web", null, "Linux")).toBe("/srv/web");
    expect(resolveProjectPathForDispatch("~/C:\\Users\\me\\app", null, "Win32")).toBe("C:\\Users\\me\\app");
    expect(resolveProjectPathForDispatch("~/code/app", null, "MacIntel")).toBe("~/code/app");
  });
});
