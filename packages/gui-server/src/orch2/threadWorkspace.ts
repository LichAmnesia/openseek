// Where a thread works: moving it to another project, a folder of its own or "No project"
// (threads.moveWorkspace), and turning a No project thread's folder into a project
// (projects.createFromThread). A No project thread gets a folder of its own under the scratch
// root, so its files never mix with another thread's.
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";

import { OrchestrationDispatchCommandError } from "@openseek-gui/contracts";

import type { OrchStore, ThreadDoc } from "./store.ts";

type Json = Record<string, unknown>;

export interface ThreadWorkspaceOptions {
  store: OrchStore;
  scratchRoot: string;
  /** The No project project, made on first use. */
  ensureScratch: () => { projectId: string };
  createProject: (id: string, title: string, workspaceRoot: string) => { id: string };
}

const fail = (message: string): never => {
  throw new OrchestrationDispatchCommandError({ message } as never);
};

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "") || "thread";

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A new folder of the thread's own under the scratch root. */
export function scratchFolderFor(scratchRoot: string, threadId: string, title: string): string {
  const base = join(scratchRoot, `${slug(title)}-${threadId.replace(/[^a-z0-9]/gi, "").slice(0, 8)}`);
  let folder = base;
  for (let n = 2; existsSync(folder); n++) folder = `${base}-${n}`;
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function threadWorkspace(options: ThreadWorkspaceOptions) {
  const { store } = options;

  const isScratch = (projectId: string) => {
    const project = store.projects.get(projectId);
    return project !== undefined && real(project.workspaceRoot) === real(options.scratchRoot);
  };

  const threadOf = (threadId: string): ThreadDoc => {
    const thread = store.threads.get(threadId);
    if (!thread || thread.deletedAt !== null) return fail("Thread not found.");
    return thread;
  };

  const busy = (thread: ThreadDoc) =>
    thread.runs.some((run) => run.status === "running" || run.status === "queued");

  const move = (thread: ThreadDoc, projectId: string, worktreePath: string | null) => {
    thread.projectId = projectId;
    thread.worktreePath = worktreePath;
    thread.updatedAt = new Date().toISOString();
    store.commitThread(thread);
  };

  return {
    /** The folder a thread launched into No project works in. */
    scratchFolder: (projectId: string, threadId: string, title: string): string | null =>
      isScratch(projectId) ? scratchFolderFor(options.scratchRoot, threadId, title) : null,

    "threads.moveWorkspace": async (input: { threadId: string; target: Json }) => {
      const thread = threadOf(input.threadId);
      if (busy(thread)) fail(`"${thread.title}" is still working. Finish or stop it first.`);
      const target = input.target;
      const projectId =
        target.type === "scratch"
          ? options.ensureScratch().projectId
          : target.type === "project"
            ? String(target.projectId)
            : thread.projectId;
      const project = store.projects.get(projectId);
      if (!project || project.deletedAt !== null) return fail("The destination project is unavailable.");

      if (target.type === "directory" || target.type === "project-directory") {
        const raw = String(target.path).replace(/^~(?=$|\/)/, homedir());
        if (!isAbsolute(raw)) fail("Enter an absolute path on the thread's machine.");
        if (!existsSync(raw) || !statSync(raw).isDirectory()) fail(`The destination directory is unavailable: ${raw}`);
        if (target.type === "project-directory") {
          // Points a project whose folder went missing at its new place.
          if (isScratch(projectId) || thread.worktreePath !== null) fail("This thread does not use the project directory.");
          project.workspaceRoot = real(raw);
          project.updatedAt = new Date().toISOString();
          store.commitProject(project);
          move(thread, projectId, null);
          return { projectId, cwd: project.workspaceRoot };
        }
        move(thread, projectId, real(raw));
        return { projectId, cwd: real(raw) };
      }

      let worktreePath: string | null = null;
      if (isScratch(projectId)) {
        const own = thread.projectId === projectId && thread.worktreePath !== null && existsSync(thread.worktreePath);
        worktreePath = own ? thread.worktreePath : scratchFolderFor(options.scratchRoot, thread.id, thread.title);
      }
      move(thread, projectId, worktreePath);
      return { projectId, cwd: worktreePath ?? project.workspaceRoot };
    },

    "projects.createFromThread": async (input: { threadId: string }) => {
      const thread = threadOf(input.threadId);
      const project = store.projects.get(thread.projectId);
      const folder = thread.worktreePath ?? project?.workspaceRoot;
      const promotedAlready = project !== undefined && project.workspaceRoot === folder && !isScratch(thread.projectId);
      if (!folder || real(dirname(folder)) !== real(options.scratchRoot) || !(isScratch(thread.projectId) || promotedAlready)) {
        return fail("Only a No project thread with its own folder can become a project.");
      }
      if (promotedAlready) return { projectId: thread.projectId };
      const moving = [...store.threads.values()].filter(
        (candidate) =>
          candidate.deletedAt === null &&
          isScratch(candidate.projectId) &&
          candidate.worktreePath !== null &&
          real(candidate.worktreePath) === real(folder),
      );
      for (const candidate of moving) {
        if (busy(candidate)) fail(`"${candidate.title}" is still working. Finish or stop it first.`);
      }
      const created = options.createProject(
        `project-${crypto.randomUUID()}`,
        thread.title.trim() || basename(folder),
        folder,
      );
      for (const candidate of moving) move(candidate, created.id, null);
      return { projectId: created.id };
    },
  };
}
