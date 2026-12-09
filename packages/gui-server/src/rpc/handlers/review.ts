// review.* — the Changes panel: uncommitted changes (untracked files included) and the
// branch's changes since it left the default branch, as unified diffs with per-file stats,
// plus whole-file contents for expanded views and the branch's commit list.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { GitCommandError } from "@openseek-gui/contracts";

import type { PlainHandlers } from "../server.ts";
import { defaultBranch, git } from "./vcs.ts";

type Json = Record<string, unknown>;

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PATCH_LIMIT = 4 * 1024 * 1024;

interface FileStat {
  path: string;
  previousPath: string | null;
  changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  additions: number;
  deletions: number;
}

const fail = (operation: string, cwd: string, detail: string): never => {
  throw new GitCommandError({ operation, command: "git", cwd, detail });
};

async function headOrEmpty(cwd: string): Promise<string> {
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return head.code === 0 ? "HEAD" : EMPTY_TREE;
}

async function untrackedFiles(cwd: string, only?: string): Promise<string[]> {
  const result = await git(cwd, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...(only ? ["--", only] : []),
  ]);
  return result.stdout.split("\u0000").filter(Boolean);
}

/** Stats for `git diff <ref>` (working tree vs ref) plus untracked files as new. */
async function statsAgainst(cwd: string, ref: string, only?: string): Promise<FileStat[]> {
  const paths = only ? ["--", only] : [];
  const [numstat, status, untracked] = await Promise.all([
    git(cwd, ["diff", "--numstat", "-M", "-z", ref, ...paths]),
    git(cwd, ["diff", "--name-status", "-M", "-z", ref, ...paths]),
    untrackedFiles(cwd, only),
  ]);
  const kinds = new Map<string, { type: string; previous: string | null }>();
  const fields = status.stdout.split("\u0000");
  for (let i = 0; i < fields.length - 1; ) {
    const code = fields[i++]!;
    if (code.startsWith("R") || code.startsWith("C")) {
      const from = fields[i++]!;
      const to = fields[i++]!;
      kinds.set(to, { type: code, previous: from });
    } else {
      kinds.set(fields[i++]!, { type: code, previous: null });
    }
  }
  const stats: FileStat[] = [];
  const parts = numstat.stdout.split("\u0000");
  for (let i = 0; i < parts.length; i += 1) {
    const head = parts[i];
    if (!head) continue;
    const [added = "0", deleted = "0", inlinePath = ""] = head.split("\t");
    let path = inlinePath;
    if (inlinePath === "") {
      // A rename: the next two fields are the old and new paths.
      i += 2;
      path = parts[i] ?? "";
    }
    const kind = kinds.get(path);
    const additions = Number.parseInt(added, 10) || 0;
    const deletions = Number.parseInt(deleted, 10) || 0;
    const changeType: FileStat["changeType"] = kind?.type.startsWith("A")
      ? "new"
      : kind?.type.startsWith("D")
        ? "deleted"
        : kind?.type.startsWith("R")
          ? additions + deletions === 0
            ? "rename-pure"
            : "rename-changed"
          : "change";
    stats.push({ path, previousPath: kind?.previous ?? null, changeType, additions, deletions });
  }
  for (const path of untracked) {
    if (stats.some((stat) => stat.path === path)) continue;
    const text = await readFile(join(cwd, path), "utf8").catch(() => "");
    const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    stats.push({ path, previousPath: null, changeType: "new", additions: text.includes("\u0000") ? 0 : lines, deletions: 0 });
  }
  return stats.sort((a, b) => a.path.localeCompare(b.path));
}

async function patchAgainst(cwd: string, ref: string, only?: string): Promise<{ diff: string; truncated: boolean }> {
  const paths = only ? ["--", only] : [];
  const tracked = await git(cwd, ["diff", "-M", "--no-color", "--no-ext-diff", ref, ...paths]);
  let diff = tracked.stdout;
  for (const path of await untrackedFiles(cwd, only)) {
    if (diff.length > PATCH_LIMIT) break;
    const added = await git(cwd, ["diff", "--no-index", "--no-color", "--", "/dev/null", path]);
    diff += added.stdout;
  }
  const truncated = diff.length > PATCH_LIMIT;
  return { diff: truncated ? diff.slice(0, PATCH_LIMIT) : diff, truncated };
}

const hash = (diff: string, files: readonly FileStat[]) =>
  createHash("sha256").update(diff).update(JSON.stringify(files)).digest("hex").slice(0, 32);

async function mergeBaseWith(cwd: string, baseRef: string | null): Promise<string | null> {
  if (!baseRef) return null;
  const result = await git(cwd, ["merge-base", "HEAD", baseRef]);
  return result.code === 0 ? result.stdout.trim() : null;
}

async function insideRepo(cwd: string, operation: string): Promise<string> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) fail(operation, cwd, "not a git repository");
  return top.stdout.trim();
}

export function reviewHandlers(): PlainHandlers {
  return {
    "review.getDiffPreview": async (input: {
      cwd: string;
      baseRef?: string;
      mergeBase?: string;
      commitSha?: string;
      sourceKind?: "working-tree" | "branch-range";
      metadataOnly?: boolean;
      trackedOnly?: boolean;
      file?: { path: string };
    }) => {
      await insideRepo(input.cwd, "review.getDiffPreview");
      const only = input.file?.path;
      const metadataOnly = input.metadataOnly === true && only === undefined;
      const build = async (id: string, kind: string, title: string, ref: string, extra: Json) => {
        const files = await statsAgainst(input.cwd, ref, only);
        const patch = metadataOnly ? { diff: "", truncated: false } : await patchAgainst(input.cwd, ref, only);
        return {
          id,
          kind,
          title,
          ...extra,
          diff: patch.diff,
          files,
          diffHash: hash(patch.diff, files),
          truncated: patch.truncated,
          ...(metadataOnly ? { patchesDeferred: true } : {}),
        };
      };

      if (input.commitSha) {
        const show = await git(input.cwd, ["show", "--format=%s", "--no-color", "-M", input.commitSha]);
        if (show.code !== 0) fail("review.getDiffPreview", input.cwd, "commit not found");
        const [subject = "", ...rest] = show.stdout.split("\n");
        const diff = rest.join("\n").replace(/^\n+/, "");
        return {
          cwd: input.cwd,
          generatedAt: new Date().toISOString(),
          sources: [
            {
              id: `commit:${input.commitSha}`,
              kind: "commit",
              title: subject.trim() || input.commitSha.slice(0, 7),
              ...(subject.trim() ? { commitSubject: subject.trim() } : {}),
              baseRef: `${input.commitSha}^`,
              headRef: input.commitSha,
              diff,
              diffHash: hash(diff, []),
              truncated: false,
            },
          ],
        };
      }

      const head = await headOrEmpty(input.cwd);
      const branch = await git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      const baseRef = input.baseRef ?? (await defaultBranch(input.cwd));
      const mergeBase = input.mergeBase ?? (await mergeBaseWith(input.cwd, baseRef));
      const sources: Json[] = [];
      if (input.sourceKind !== "branch-range") {
        sources.push(
          await build("working-tree", "working-tree", "Uncommitted", head, { baseRef: "HEAD", headRef: null }),
        );
      }
      if (input.sourceKind !== "working-tree") {
        sources.push(
          await build(
            "branch-range",
            "branch-range",
            baseRef ? `Changes vs ${baseRef}` : "Changes",
            mergeBase ?? head,
            {
              baseRef: baseRef ?? null,
              headRef: branch.code === 0 ? branch.stdout.trim() : "HEAD",
              ...(mergeBase ? { mergeBase } : {}),
            },
          ),
        );
      }
      return { cwd: input.cwd, generatedAt: new Date().toISOString(), sources };
    },

    "review.getDiffFileContents": async (input: {
      cwd: string;
      sourceKind: "working-tree" | "branch-range" | "commit";
      changeType: string;
      baseRef: string | null;
      headRef: string | null;
      oldPath: string;
      newPath: string;
    }) => {
      const root = await insideRepo(input.cwd, "review.getDiffFileContents");
      const showAt = async (revision: string, path: string) => {
        const result = await git(input.cwd, ["show", "--end-of-options", `${revision}:${path}`]);
        if (result.code !== 0) return "";
        if (result.stdout.includes("\u0000")) {
          fail("review.getDiffFileContents", input.cwd, `Cannot expand binary file '${path}'.`);
        }
        return result.stdout;
      };
      let oldRevision: string | null = input.baseRef;
      if (input.sourceKind === "branch-range") {
        oldRevision = (await mergeBaseWith(input.cwd, input.baseRef)) ?? input.baseRef;
      }
      if (oldRevision === "HEAD" && (await headOrEmpty(input.cwd)) === EMPTY_TREE) oldRevision = null;
      const oldContents =
        input.changeType === "new" || oldRevision === null ? "" : await showAt(oldRevision, input.oldPath);
      let newContents = "";
      if (input.changeType !== "deleted") {
        if (input.sourceKind === "commit" && input.headRef) {
          newContents = await showAt(input.headRef, input.newPath);
        } else {
          const target = resolve(root, input.newPath);
          if (target !== root && !target.startsWith(root + sep)) {
            fail("review.getDiffFileContents", input.cwd, "path resolves outside the workspace");
          }
          newContents = await readFile(target, "utf8").catch(() => "");
          if (newContents.includes("\u0000")) {
            fail("review.getDiffFileContents", input.cwd, `Cannot expand binary file '${relative(root, target)}'.`);
          }
        }
      }
      return { oldContents, newContents };
    },

    "review.getBranchCommits": async (input: { cwd: string; baseRef?: string }) => {
      await insideRepo(input.cwd, "review.getBranchCommits");
      const baseRef = input.baseRef ?? (await defaultBranch(input.cwd));
      const range = baseRef ? [`${baseRef}..HEAD`] : ["HEAD"];
      const limit = 200;
      const log = await git(input.cwd, ["log", `--max-count=${limit + 1}`, "--format=%H%x09%s%x09%cI", ...range]);
      if (log.code !== 0) return { commits: [], truncated: false };
      const commits = log.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha = "", subject = "", committedAt = ""] = line.split("\t");
          return { sha, subject, committedAt };
        });
      return { commits: commits.slice(0, limit), truncated: commits.length > limit };
    },
  } as PlainHandlers;
}
