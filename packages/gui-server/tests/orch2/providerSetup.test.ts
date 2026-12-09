import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AuthState, ProviderAuth, signInUrl } from "../../src/orch2/providerAuth.ts";
import { ProviderInstall } from "../../src/orch2/providerInstall.ts";

const dir = mkdtempSync(join(tmpdir(), "provider-setup-"));
const script = (name: string, body: string) => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

// A stand-in `claude`: prints claude.ai's link, or opens it through $BROWSER, and takes the code on stdin.
const claude = script(
  "claude",
  `marker="${dir}/claude-signed-in"
case "$1 $2" in
  "auth status") if [ -f "$marker" ]; then echo '{"loggedIn": true}'; else echo '{"loggedIn": false}'; fi; exit 0;;
  "auth logout") rm -f "$marker"; exit 0;;
esac
if [ "$BROWSER" != "true" ]; then "$BROWSER" "https://claude.ai/oauth/authorize?local=1"; sleep 0.3; touch "$marker"; exit 0; fi
echo "Open this link: https://claude.ai/oauth/authorize?code=true"
read code
if [ "$code" = "good-code" ]; then touch "$marker"; exit 0; fi
exit 1`,
);
const codex = script(
  "codex",
  `case "$1 $2" in
  "login status") if [ -f "${dir}/codex-key" ]; then echo "Logged in using an API key"; else echo "Not logged in"; fi; exit 0;;
  "login --with-api-key") cat > "${dir}/codex-key"; exit 0;;
esac
exit 2`,
);

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
};

function setup() {
  let changes = 0;
  const auth = new ProviderAuth({
    resolve: (id) => (id === "claudeAgent" ? { driver: id, binary: claude } : id === "codex" ? { driver: id, binary: codex } : null),
    onChanged: () => {
      changes += 1;
    },
  });
  const states: AuthState[] = [];
  return { auth, states, changes: () => changes };
}

test("Claude sign-in shows claude.ai's link and passes the pasted code to the CLI", async () => {
  const { auth, states, changes } = setup();
  auth.subscribe("claudeAgent", (state) => states.push(state));
  expect(states[0]!.methods.map((m) => m.id)).toEqual(["claudeai", "console", "sso"]);
  const started = auth.start({ instanceId: "claudeAgent" });
  await until(() => states.at(-1)!.phase === "waiting");
  expect(states.at(-1)!.interaction).toMatchObject({
    type: "browser",
    url: "https://claude.ai/oauth/authorize?code=true",
    acceptsCallback: true,
  });
  expect(() => auth.complete({ instanceId: "claudeAgent", flowId: started.flowId!, callbackUrl: "two words" })).toThrow(
    "Paste the code",
  );
  auth.complete({ instanceId: "claudeAgent", flowId: started.flowId!, callbackUrl: " good-code " });
  await until(() => states.at(-1)!.phase === "succeeded");
  expect(changes()).toBe(1);
  // Nothing the person typed is kept in the state.
  expect(JSON.stringify(states)).not.toContain("good-code");
  await auth.logout("claudeAgent");
  expect(existsSync(join(dir, "claude-signed-in"))).toBe(false);
});

test("on the same machine the link the CLI opens is used, and its callback finishes sign-in", async () => {
  const { auth, states } = setup();
  auth.subscribe("claudeAgent", (state) => states.push(state));
  auth.start({ instanceId: "claudeAgent", methodId: "console", callbackMode: "server" });
  await until(() => states.some((s) => s.phase === "waiting"));
  expect(states.find((s) => s.phase === "waiting")!.interaction).toMatchObject({
    url: "https://claude.ai/oauth/authorize?local=1",
    acceptsCallback: false,
  });
  await until(() => states.at(-1)!.phase === "succeeded");
  await auth.logout("claudeAgent");
});

test("a wrong code fails, and cancelling stops the CLI", async () => {
  const { auth, states } = setup();
  auth.subscribe("claudeAgent", (state) => states.push(state));
  let flow = auth.start({ instanceId: "claudeAgent" });
  await until(() => states.at(-1)!.phase === "waiting");
  auth.complete({ instanceId: "claudeAgent", flowId: flow.flowId!, callbackUrl: "bad-code" });
  await until(() => states.at(-1)!.phase === "failed");
  expect(states.at(-1)!.message).toContain("could not finish sign-in");
  flow = auth.start({ instanceId: "claudeAgent" });
  await until(() => states.at(-1)!.phase === "waiting");
  expect(auth.cancel({ instanceId: "claudeAgent", flowId: flow.flowId! }).phase).toBe("cancelled");
  expect(() => auth.complete({ instanceId: "claudeAgent", flowId: flow.flowId!, callbackUrl: "good-code" })).toThrow(
    "has ended",
  );
});

test("a Codex API key goes to the CLI's stdin and nowhere else", async () => {
  const { auth, states } = setup();
  auth.subscribe("codex", (state) => states.push(state));
  const flow = auth.start({ instanceId: "codex", methodId: "apiKey" });
  await until(() => states.at(-1)!.phase === "waiting");
  expect(states.at(-1)!.interaction).toMatchObject({ type: "credentials", fields: [{ name: "apiKey", secret: true }] });
  auth.respond({ instanceId: "codex", flowId: flow.flowId!, response: { type: "credentials", values: { apiKey: "sk-test-1" } } });
  await until(() => states.at(-1)!.phase === "succeeded");
  expect(readFileSync(join(dir, "codex-key"), "utf8").trim()).toBe("sk-test-1");
  expect(JSON.stringify(states)).not.toContain("sk-test-1");
});

test("providers without a sign-in command say so", () => {
  const { auth } = setup();
  expect(() => auth.start({ instanceId: "nope" })).toThrow("no longer available");
});

test("sign-in links are https on the vendor's hosts only", () => {
  expect(signInUrl("go to https://claude.ai/x now", /(?:^|\.)claude\.ai$/u)).toBe("https://claude.ai/x");
  expect(signInUrl("http://claude.ai/x https://evil.example/claude.ai", /(?:^|\.)claude\.ai$/u)).toBeUndefined();
});

test("installing runs the vendor script and reports the CLI it left", async () => {
  let installed: string | null = null;
  const install = new ProviderInstall({
    resolve: (id) => ({ driver: id, binary: installed, version: installed ? "1.2.3" : null }),
    onChanged: () => {},
    command: (driver) => (driver === "codex" ? "echo fetching; true" : "echo 'curl: (6) Could not resolve host' >&2; exit 6"),
  });
  const states: any[] = [];
  install.subscribe("codex", (s) => states.push(s));
  expect(states[0]).toMatchObject({ phase: "idle", installedVersion: null, canRemove: false });
  installed = join(dir, "codex");
  install.start("codex");
  await until(() => states.at(-1).phase === "succeeded");
  expect(states.at(-1)).toMatchObject({ version: "1.2.3", executablePath: installed });
  install.start("claudeAgent");
  const failed: any[] = [];
  install.subscribe("claudeAgent", (s) => failed.push(s));
  await until(() => failed.at(-1).phase === "failed");
  expect(failed.at(-1).message).toContain("Could not resolve host");
  expect(() => install.start("grok")).toThrow("cannot install");
});
