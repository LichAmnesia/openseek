// GitHub as a source-control provider, through the `gh` CLI and its own sign-in: discovery and
// auth status, repository lookup, clone, publish (`gh repo create --source`) and stars.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

import { SourceControlRepositoryError, SourceControlSignInError } from "@openseek-gui/contracts";
import type { PlainHandlers } from "../server.ts";
import { defaultGh } from "./gitActions.ts";
import { git } from "./vcs.ts";

type Run = (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const none = { _tag: "None" } as const;
const some = (value: string) => ({ _tag: "Some", value }) as const;

export interface GhAccount {
  host: string;
  account: string;
  active: boolean;
  authenticated: boolean;
  error?: string;
  environmentVariable?: string;
}

/** Accounts from `gh auth status` text; tokens it prints are masked and never kept. */
export function parseGhAuthStatus(text: string): GhAccount[] {
  const accounts: GhAccount[] = [];
  let host = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^[a-z0-9.-]+\.[a-z]+$/i.test(line)) {
      host = line;
      continue;
    }
    const ok = /Logged in to (\S+) account (\S+)(?: \((\S+)\))?/.exec(line);
    const failed = /Failed to log in to (\S+) account (\S+)(?: \((\S+)\))?/.exec(line);
    const match = ok ?? failed;
    if (match) {
      const source = match[3];
      accounts.push({
        host: match[1] ?? host,
        account: match[2]!,
        active: false,
        authenticated: ok !== null,
        ...(failed ? { error: "The stored token no longer works." } : {}),
        ...(source && /^[A-Z_]+$/.test(source) ? { environmentVariable: source } : {}),
      });
      continue;
    }
    if (/Active account: true/.test(line) && accounts.length > 0) accounts.at(-1)!.active = true;
  }
  return accounts;
}

function repoFrom(json: string) {
  const parsed = JSON.parse(json) as { nameWithOwner: string; url: string; sshUrl: string };
  return {
    provider: "github",
    nameWithOwner: parsed.nameWithOwner,
    url: parsed.url,
    sshUrl: parsed.sshUrl,
  };
}

/** `owner/name`, a github URL or an ssh remote, as `owner/name`. */
export function repositorySlug(text: string): string {
  const trimmed = text.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const match = /github\.com[/:]([^/]+\/[^/]+)$/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

export interface SourceControlOptions {
  gh?: Run;
  homeDir?: string;
}

export function sourceControlHandlers(options: SourceControlOptions = {}): PlainHandlers {
  const gh = options.gh ?? defaultGh;
  const home = options.homeDir ?? homedir();
  const fail = (operation: string, detail: string): never => {
    throw new SourceControlRepositoryError({ provider: "github" as never, operation, detail });
  };
  const ghOrFail = async (operation: string, cwd: string, args: readonly string[]) => {
    const result = await gh(cwd, args).catch((error: unknown) => ({
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }));
    if (result.code !== 0) fail(operation, result.stderr.trim() || `gh ${args[0]} failed.`);
    return result.stdout;
  };
  const lookup = async (repository: string, cwd = home) =>
    repoFrom(await ghOrFail("lookupRepository", cwd, ["repo", "view", repositorySlug(repository), "--json", "nameWithOwner,url,sshUrl"]));
  const isGithub = (provider: unknown) => provider === undefined || provider === "github";

  // Upstream's built-in forge drivers offer no device sign-in either: it answers "unsupported" and
  // the UI points to a token or the host's CLI (`gh auth login`).
  const signInUnsupported = async (input: unknown): Promise<never> => {
    const { provider, host } = input as { provider: string; host: string };
    throw new SourceControlSignInError({
      provider: provider as never,
      host,
      reason: "unsupported",
      detail: `This server cannot sign in to ${provider}. Use a token or the host's CLI.`,
    });
  };
  return {
    "sourceControl.signInStart": signInUnsupported,
    "sourceControl.signInWait": signInUnsupported,
    "sourceControl.signInCancel": signInUnsupported,
    "sourceControl.lookupRepository": async (payload) => {
      const input = payload as { provider: string; repository: string; cwd?: string };
      if (!isGithub(input.provider)) fail("lookupRepository", `${input.provider} isn't supported yet.`);
      return lookup(input.repository, input.cwd);
    },
    "sourceControl.cloneRepository": async (payload) => {
      const input = payload as {
        provider?: string;
        repository?: string;
        remoteUrl?: string;
        destinationPath: string;
        protocol?: "auto" | "ssh" | "https";
      };
      const raw = input.destinationPath.replace(/^~(?=\/|$)/, home);
      const destination = isAbsolute(raw) ? raw : resolve(home, raw);
      if (existsSync(destination) && readdirSync(destination).length > 0) {
        fail("cloneRepository", `${destination} already exists and isn't empty.`);
      }
      const repository = input.repository && isGithub(input.provider) ? await lookup(input.repository) : null;
      const remoteUrl =
        input.remoteUrl ?? (repository ? (input.protocol === "ssh" ? repository.sshUrl : `${repository.url}.git`) : null);
      if (!remoteUrl) fail("cloneRepository", "Name a repository or a remote URL to clone.");
      mkdirSync(dirname(destination), { recursive: true });
      const cloned = await git(dirname(destination), ["clone", remoteUrl!, destination]);
      if (cloned.code !== 0) fail("cloneRepository", cloned.stderr.trim() || "git clone failed.");
      return { cwd: destination, remoteUrl: remoteUrl!, repository };
    },
    "sourceControl.publishRepository": async (payload) => {
      const input = payload as {
        cwd: string;
        provider: string;
        repository: string;
        visibility: "private" | "public";
        remoteName?: string;
        protocol?: "auto" | "ssh" | "https";
      };
      if (!isGithub(input.provider)) fail("publishRepository", `${input.provider} isn't supported yet.`);
      const remoteName = input.remoteName ?? "origin";
      const existing = await git(input.cwd, ["remote", "get-url", remoteName]);
      if (existing.code === 0) fail("publishRepository", `The remote ${remoteName} already exists.`);
      const branch = (await git(input.cwd, ["branch", "--show-current"])).stdout.trim() || "main";
      const hasCommits = (await git(input.cwd, ["rev-parse", "--verify", "HEAD"])).code === 0;
      await ghOrFail("publishRepository", input.cwd, [
        "repo",
        "create",
        input.repository,
        `--${input.visibility}`,
        "--source",
        ".",
        "--remote",
        remoteName,
        ...(hasCommits ? ["--push"] : []),
      ]);
      const repository = await lookup(input.repository, input.cwd);
      const remoteUrl = (await git(input.cwd, ["remote", "get-url", remoteName])).stdout.trim() || repository.url;
      return { repository, remoteName, remoteUrl, branch, status: hasCommits ? "pushed" : "remote_added" };
    },
    "sourceControl.starred": async (payload) => {
      const input = payload as { provider: string; host: string; repository: string };
      if (!isGithub(input.provider)) return false;
      const result = await gh(home, ["api", "--hostname", input.host, `user/starred/${repositorySlug(input.repository)}`]).catch(() => null);
      return result?.code === 0;
    },
    "sourceControl.star": async (payload) => {
      const input = payload as { provider: string; host: string; repository: string };
      if (!isGithub(input.provider)) return false;
      const result = await gh(home, ["api", "--hostname", input.host, "-X", "PUT", `user/starred/${repositorySlug(input.repository)}`]).catch(() => null);
      return result?.code === 0;
    },
    // The server signs in through `gh`, never a forge app of its own.
    "sourceControl.appAccess": async () => ({ status: "signed-out" }),
  } as PlainHandlers;
}

/** The GitHub row of server.discoverSourceControl. */
export async function githubDiscovery(gh: Run = defaultGh, cwd = homedir()) {
  const version = await gh(cwd, ["--version"]).catch(() => null);
  const base = {
    kind: "github",
    label: "GitHub",
    executable: "gh",
    installHint: "Install the GitHub CLI from https://cli.github.com",
  };
  if (!version || version.code !== 0) {
    return {
      ...base,
      status: "missing",
      version: none,
      detail: none,
      auth: { status: "unknown", account: none, host: none, detail: none },
    };
  }
  const status = await gh(cwd, ["auth", "status"]).catch(() => null);
  const accounts = parseGhAuthStatus(`${status?.stdout ?? ""}\n${status?.stderr ?? ""}`);
  const active = accounts.find((a) => a.active && a.authenticated) ?? accounts.find((a) => a.authenticated);
  const versionText = /gh version (\S+)/.exec(version.stdout)?.[1];
  return {
    ...base,
    status: "available",
    version: versionText ? some(versionText) : none,
    detail: none,
    auth: {
      status: active ? "authenticated" : "unauthenticated",
      account: active ? some(active.account) : none,
      host: active ? some(active.host) : none,
      detail: active ? none : some("Run `gh auth login` to sign in."),
      accounts,
    },
  };
}

