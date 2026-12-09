import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startUpstreamServer } from "../../src/rpc/app.ts";
import { miscHandlers } from "../../src/rpc/handlers/misc.ts";
import {
  githubDiscovery,
  parseGhAuthStatus,
  repositorySlug,
  sourceControlHandlers,
} from "../../src/rpc/handlers/sourceControl.ts";
import { git } from "../../src/rpc/handlers/vcs.ts";
import { rpc } from "./harness.ts";

const AUTH = `github.com
  ✓ Logged in to github.com account octo (keyring)
  - Active account: true
  - Token: gho_************************************
  X Failed to log in to github.com account old (GH_TOKEN)
  - Active account: false
`;

const home = mkdtempSync(join(tmpdir(), "sc-"));
const source = join(home, "source");
mkdirSync(source);
await git(source, ["init", "-q", "-b", "main"]);
writeFileSync(join(source, "a.txt"), "a\n");
await git(source, ["add", "."]);
await git(source, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);

const calls: string[][] = [];
const fakeGh = async (_cwd: string, args: readonly string[]) => {
  calls.push([...args]);
  const joined = args.join(" ");
  if (joined === "--version") return { code: 0, stdout: "gh version 2.89.0 (2026-03-26)\n", stderr: "" };
  if (joined === "auth status") return { code: 0, stdout: AUTH, stderr: "" };
  if (args[0] === "repo" && args[1] === "view") {
    if (args[2] === "octo/missing") return { code: 1, stdout: "", stderr: "Could not resolve to a Repository" };
    return {
      code: 0,
      stdout: JSON.stringify({ nameWithOwner: args[2], url: source, sshUrl: `git@github.com:${args[2]}.git` }),
      stderr: "",
    };
  }
  if (joined.includes("user/starred/octo/yes")) return { code: 0, stdout: "", stderr: "" };
  return { code: 1, stdout: "", stderr: "HTTP 404" };
};

const info = { environmentId: "env-sc", label: "T", serverVersion: "0.1.14", cwd: "/tmp" };
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: {
    ...miscHandlers(() => [], async () => [await githubDiscovery(fakeGh, home)]),
    ...sourceControlHandlers({ gh: fakeGh, homeDir: home }),
  },
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

describe("github source control", () => {
  test("parses gh auth status without keeping tokens", () => {
    const accounts = parseGhAuthStatus(AUTH);
    expect(accounts).toEqual([
      { host: "github.com", account: "octo", active: true, authenticated: true },
      {
        host: "github.com",
        account: "old",
        active: false,
        authenticated: false,
        error: "The stored token no longer works.",
        environmentVariable: "GH_TOKEN",
      },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("gho_");
  });

  test("slugs", () => {
    expect(repositorySlug("https://github.com/a/b.git")).toBe("a/b");
    expect(repositorySlug("git@github.com:a/b.git")).toBe("a/b");
    expect(repositorySlug("a/b")).toBe("a/b");
  });

  test("discovery lists GitHub as signed in", async () => {
    const result: any = await call.value((c) => c("server.discoverSourceControl", {}));
    const github = result.sourceControlProviders[0];
    expect(github.kind).toBe("github");
    expect(github.auth.status).toBe("authenticated");
    expect(github.auth.account.value).toBe("octo");
  });

  test("lookup, typed failure, clone and stars", async () => {
    const repo: any = await call.value((c) => c("sourceControl.lookupRepository", { provider: "github", repository: "octo/demo" }));
    expect(repo.nameWithOwner).toBe("octo/demo");
    const missing: any = await call
      .value((c) => c("sourceControl.lookupRepository", { provider: "github", repository: "octo/missing" }))
      .catch((error) => error);
    expect(missing._tag).toBe("SourceControlRepositoryError");

    const cloned: any = await call.value((c) =>
      c("sourceControl.cloneRepository", { remoteUrl: source, destinationPath: join(home, "copy") }),
    );
    expect(cloned.cwd).toBe(join(home, "copy"));
    expect((await git(join(home, "copy"), ["log", "--oneline"])).stdout).toContain("init");

    expect(await call.value((c) => c("sourceControl.starred", { provider: "github", host: "github.com", repository: "octo/yes" }))).toBe(true);
    expect(await call.value((c) => c("sourceControl.starred", { provider: "github", host: "github.com", repository: "octo/no" }))).toBe(false);
    expect(calls.some((args) => args.includes("PUT"))).toBe(false);
  });
});
