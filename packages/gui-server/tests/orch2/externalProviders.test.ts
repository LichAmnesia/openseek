import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ServerProvider } from "@openseek-gui/contracts";

import { externalProviders, instanceEnv, parseAuthStatus } from "../../src/orch2/externalProviders.ts";

describe("external providers", () => {
  test("reports each CLI's version, sign-in and models", async () => {
    let instances: Record<string, { driver: string; enabled?: boolean }> = {};
    const external = externalProviders(
      () => instances,
      async ({ driver }) =>
        driver === "codex"
          ? { path: "/bin/codex", version: "0.98.0", signedIn: true, authLabel: "ChatGPT" }
          : { path: null, version: null, signedIn: null },
    );
    await external.ready;
    const [codex, claude] = external.providers() as any[];
    for (const entry of [codex, claude]) Schema.decodeUnknownSync(ServerProvider)(entry);
    expect(codex).toMatchObject({
      instanceId: "codex",
      installed: true,
      version: "0.98.0",
      status: "ready",
      auth: { status: "authenticated", label: "ChatGPT" },
    });
    expect(codex.availability).toBeUndefined();
    expect(codex.models.map((m: any) => m.slug)).toEqual(["default"]);
    expect(claude).toMatchObject({ instanceId: "claudeAgent", installed: false, status: "error", availability: "unavailable" });

    instances = { codex: { driver: "codex", enabled: false } };
    expect((external.providers() as any[])[0]).toMatchObject({ enabled: false, status: "disabled" });
  });

  test("reads the CLIs' sign-in answers without keeping the account", () => {
    expect(parseAuthStatus("claudeAgent", '{"loggedIn": true, "email": "a@b.c", "subscriptionType": "max"}')).toEqual({
      signedIn: true,
      authLabel: "Claude Max",
    });
    expect(parseAuthStatus("claudeAgent", '{"loggedIn": false}')).toEqual({ signedIn: false });
    expect(parseAuthStatus("codex", "Logged in using ChatGPT\n")).toEqual({ signedIn: true, authLabel: "ChatGPT" });
    expect(parseAuthStatus("codex", "Not logged in\n")).toEqual({ signedIn: false });
  });
  test("lists a second account as its own instance, probed and run under its own home", async () => {
    const probed: Record<string, Record<string, string> | undefined> = {};
    const instances = {
      claude_work: { driver: "claudeAgent", displayName: "Claude (work)", accentColor: "#f97316", config: { homePath: "/homes/claude-work" } },
      codex_personal: { driver: "codex", config: { homePath: "/homes/codex", shadowHomePath: "/homes/codex-personal" } },
    };
    const external = externalProviders(
      () => instances,
      async ({ driver }, _binary, env) => {
        probed[`${driver}:${env?.CLAUDE_CONFIG_DIR ?? env?.CODEX_HOME ?? "default"}`] = env;
        return { path: `/bin/${driver}`, version: "1.0.0", signedIn: env?.CLAUDE_CONFIG_DIR ? false : true };
      },
    );
    await external.ready;
    const all = external.providers() as any[];
    for (const entry of all) Schema.decodeUnknownSync(ServerProvider)(entry);
    expect(all.map((p) => p.instanceId)).toEqual(["codex", "codex_personal", "claudeAgent", "claude_work", "antigravity", "grok"]);
    expect(all.find((p) => p.instanceId === "claude_work")).toMatchObject({
      driver: "claudeAgent",
      displayName: "Claude (work)",
      accentColor: "#f97316",
      auth: { status: "unauthenticated" },
      message: "Sign in to Claude (work) to use it.",
    });
    expect(all.find((p) => p.instanceId === "claudeAgent")).toMatchObject({ auth: { status: "authenticated" } });
    expect(Object.keys(probed).sort()).toContain("claudeAgent:/homes/claude-work");
    expect(external.lookup("codex_personal")).toEqual({
      driver: "codex",
      binary: "/bin/codex",
      version: "1.0.0",
      env: { CODEX_HOME: "/homes/codex-personal" },
    });
    expect(external.lookup("claudeAgent")?.env).toEqual({});
    expect(external.lookup("missing")).toBeNull();
    expect(external.refreshIfChanged()).toBeUndefined();
    (instances as Record<string, unknown>).claude_play = { driver: "claudeAgent", config: { homePath: "/homes/play" } };
    await external.refreshIfChanged();
    expect(Object.keys(probed)).toContain("claudeAgent:/homes/play");
  });

  test("an instance's home only reaches the CLI it belongs to", () => {
    expect(instanceEnv("claudeAgent", { homePath: "  " })).toEqual({});
    expect(instanceEnv("codex", { homePath: "/a" })).toEqual({ CODEX_HOME: "/a" });
    expect(instanceEnv("grok", { homePath: "/a" })).toEqual({});
    expect(instanceEnv("claudeAgent", { homePath: "~/c" }).CLAUDE_CONFIG_DIR?.endsWith("/c")).toBe(true);
  });
});
