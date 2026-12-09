import { describe, expect, test } from "bun:test";
import { getProvider } from "@openseek/provider";
import { parseArgv } from "../src/argv.ts";
import { buildServeConfig, THREAD_DIRECTIVE } from "../src/serve.ts";

const config = (over: object = {}) =>
  ({ provider: "custom", model: "m", apiKey: "k", baseURL: "http://127.0.0.1:1/v1", ...over }) as never;

describe("serve wiring", () => {
  test("the configured provider and model drive turns; tools and policy are present", () => {
    const c = buildServeConfig({}, config(), "PROJECT RULES", "/work", {});
    expect(c.agent?.provider.id).toBe(getProvider("custom")?.id as string);
    expect(c.agent?.model).toBe("m");
    expect(c.agent?.baseURL).toBe("http://127.0.0.1:1/v1");
    expect(c.agent?.cwd).toBe("/work");
    expect(c.agent?.system).toEqual([THREAD_DIRECTIVE, "PROJECT RULES"]);
    expect(c.agent?.tools.has("bash")).toBe(true);
    expect(typeof c.agent?.toolPolicy).toBe("function");
  });

  test("the default policy stops a write outside the workspace", () => {
    const c = buildServeConfig({}, config(), null, "/work", {});
    const deny = c.agent?.toolPolicy?.({ id: "1", name: "write", input: { path: "/etc/x" }, cwd: "/work", mode: "yolo" });
    expect(deny?.allow).toBe(false);
  });

  test("--model and --provider override config", () => {
    const c = buildServeConfig({ model: "other" }, config(), null, "/w", {});
    expect(c.agent?.model).toBe("other");
  });

  test("a provider with no base URL leaves turns disabled with the reason, not a crash at request time", () => {
    const c = buildServeConfig({}, config({ baseURL: undefined }), null, "/w", {});
    expect(c.agent).toBeUndefined();
    expect(c.agentUnavailable).toBeTruthy();
  });

  test("no browser origin is allowed by default; --cors and the token env are honored", () => {
    expect(buildServeConfig({}, config(), null, "/w", {}).corsOrigins).toEqual([]);
    const args = parseArgv(["serve", "--http", "--cors", "https://a.dev, https://b.dev"]);
    expect(args.cors).toEqual(["https://a.dev", "https://b.dev"]);
    expect(buildServeConfig(args, config(), null, "/w", {}).corsOrigins).toEqual(["https://a.dev", "https://b.dev"]);
    expect(buildServeConfig({}, config(), null, "/w", { OPENSEEK_SERVER_TOKEN: "t" }).authToken).toBe("t");
    expect(buildServeConfig({}, config(), null, "/w", {}).authToken).toBeUndefined();
  });
});
