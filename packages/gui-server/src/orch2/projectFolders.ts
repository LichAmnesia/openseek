// Folders behind projects: a new named project's starter repository (projects.createNew), and
// the repositories a project folder holds (workspace.listFolders / workspace.scanFolders).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { newProjectFolderName } from "@openseek-gui/shared/path";

import { git } from "../rpc/handlers/vcs.ts";

const ICON_BACKGROUNDS = ["#dc2626", "#ea580c", "#d97706", "#16a34a", "#0891b2", "#2563eb", "#7c3aed", "#db2777"];

const escapeXml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** A colored tile with the name's initials; the favicon lookup finds it at assets/icon.svg. */
export function projectIconSvg(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const initials =
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? "")
      .join("")
      .toUpperCase() || "?";
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  const background = ICON_BACKGROUNDS[hash % ICON_BACKGROUNDS.length];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${escapeXml(initials)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

/**
 * Makes `<root>/<slug>` (or `<slug>-2`, …) a git repository with a README and an icon, and
 * commits them. The folder stays when the commit fails (no git identity): that is reported.
 */
export async function scaffoldNamedProject(
  root: string,
  name: string,
): Promise<{ workspaceRoot: string; commitError?: string }> {
  mkdirSync(root, { recursive: true });
  const slug = newProjectFolderName(name);
  let workspaceRoot = "";
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidate = join(root, attempt === 1 ? slug : `${slug}-${attempt}`);
    try {
      mkdirSync(candidate);
      workspaceRoot = candidate;
      break;
    } catch {
      // Taken: try the next suffix.
    }
  }
  if (!workspaceRoot) throw new Error(`No free folder for "${name}" in ${root}.`);
  const configured = await git(workspaceRoot, ["config", "--get", "init.defaultBranch"]);
  const branch = configured.code === 0 && configured.stdout.trim() ? configured.stdout.trim() : "main";
  const init = await git(workspaceRoot, ["init", `--initial-branch=${branch}`]);
  if (init.code !== 0) throw new Error(init.stderr.trim() || "git init failed.");
  writeFileSync(
    join(workspaceRoot, "README.md"),
    `<img src="assets/icon.svg" width="64" height="64" alt="">\n\n# ${name}\n\nCreated in OpenSeek.\n`,
  );
  mkdirSync(join(workspaceRoot, "assets"));
  writeFileSync(join(workspaceRoot, "assets", "icon.svg"), projectIconSvg(name));
  await git(workspaceRoot, ["-c", "core.safecrlf=false", "add", "--force", "--", "README.md", "assets/icon.svg"]);
  const commit = await git(workspaceRoot, ["commit", "--message", "Initial commit"]);
  if (commit.code === 0) return { workspaceRoot };
  const detail = commit.stderr.trim().split("\n").at(-1) ?? "";
  return { workspaceRoot, commitError: detail || "Initial commit failed." };
}

const isGitRepository = (path: string) => existsSync(join(path, ".git"));

async function hasCommits(path: string): Promise<boolean> {
  return (await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"])).code === 0;
}

/** Repositories one level under `root`, by name; hidden folders and node_modules skipped. */
function childRepositories(root: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => join(root, name))
    .filter((path) => {
      try {
        return statSync(path).isDirectory() && isGitRepository(path);
      } catch {
        return false;
      }
    })
    .sort((a, b) => basename(a).localeCompare(basename(b)));
}

/** workspace.listFolders: the project folder's own repositories, found now. */
export async function listProjectFolders(workspaceRoot: string) {
  if (!existsSync(workspaceRoot)) {
    return { folders: [{ name: basename(workspaceRoot) || workspaceRoot, path: workspaceRoot, state: "missing" }] };
  }
  if (isGitRepository(workspaceRoot)) {
    return {
      folders: [
        {
          name: basename(workspaceRoot),
          path: workspaceRoot,
          state: "git",
          discovered: true,
          hasCommits: await hasCommits(workspaceRoot),
        },
      ],
    };
  }
  const children = childRepositories(workspaceRoot);
  return {
    folders: await Promise.all(
      children.map(async (path) => ({
        name: basename(path),
        path,
        state: "git",
        discovered: true,
        hasCommits: await hasCommits(path),
      })),
    ),
  };
}

/** workspace.scanFolders: what adding `workspaceRoot` as a project would track. */
export function scanFolders(workspaceRoot: string) {
  const root = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
  const codeWorkspace = existsSync(root)
    ? readdirSync(root).find((name) => name.endsWith(".code-workspace"))
    : undefined;
  if (codeWorkspace) {
    try {
      // .code-workspace files are JSON with comments and trailing commas.
      const text = readFileSync(join(root, codeWorkspace), "utf8")
        .replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, "$1")
        .replace(/,\s*([}\]])/g, "$1");
      const folders = (JSON.parse(text).folders ?? []) as Array<{ path?: string; name?: string }>;
      return {
        workspaceRoot: root,
        isGitRepository: isGitRepository(root),
        codeWorkspaceFile: join(root, codeWorkspace),
        folders: folders
          .filter((folder) => typeof folder.path === "string")
          .map((folder) => {
            const path = resolve(root, folder.path!);
            return {
              path,
              name: folder.name?.trim() || basename(path) || path,
              isGitRepository: isGitRepository(path),
              source: "code-workspace",
            };
          }),
      };
    } catch {
      // An unreadable workspace file falls back to the folder's children.
    }
  }
  return {
    workspaceRoot: root,
    isGitRepository: isGitRepository(root),
    codeWorkspaceFile: null,
    folders: childRepositories(root).map((path) => ({
      path,
      name: basename(path),
      isGitRepository: true,
      source: "child",
    })),
  };
}
