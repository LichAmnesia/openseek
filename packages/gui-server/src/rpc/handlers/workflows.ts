// workflows.*: the definition files are real (read, written and deleted in the workflows folder),
// but this server has no workflow engine yet, so nothing runs: the run lists stay empty and every
// definition reports that it is not loaded.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { WorkflowRequestError } from "@openseek-gui/contracts";

import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";

/** The names upstream loads: a module file directly in the folder. */
const DEFINITION_FILE = /^[A-Za-z0-9_][\w.-]*\.(ts|mts|js|mjs)$/;
const NOT_RUN = "Workflows do not run on this server yet; the file is kept but not loaded.";

export interface WorkflowOptions {
  directory: string;
  /** Moves a deleted file out of the folder rather than unlinking it. */
  trash?: (path: string) => void;
}

export function workflowHandlers(options: WorkflowOptions): PlainHandlers {
  const { directory } = options;
  let revision = 1;
  const listeners = new Set<() => void>();
  const changed = () => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  const names = () => {
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) => DEFINITION_FILE.test(name) && statSync(join(directory, name)).isFile())
      .sort();
  };

  const definition = () => ({ revision, problem: names().length > 0 ? NOT_RUN : null });

  const files = () => ({
    directory,
    single: false,
    files: names().map((name) => ({
      name,
      source: readFileSync(join(directory, name), "utf8"),
      workflows: [],
      problems: [{ message: NOT_RUN, file: name }],
    })),
    problems: [],
    ...definition(),
  });

  /** Why a name cannot be a definition file, or null. Saves and deletes report it as a problem. */
  const badName = (name: string) =>
    DEFINITION_FILE.test(name)
      ? null
      : { changed: false, problems: [{ message: `A workflow file is a .ts, .mts, .js or .mjs file in the folder: ${name}` }] };

  const noRun = (runId: string): never => {
    throw new WorkflowRequestError({ message: `No workflow run ${runId} on this server.` });
  };

  const trash =
    options.trash ??
    ((path: string) => {
      const bin = join(directory, ".deleted");
      mkdirSync(bin, { recursive: true });
      renameSync(path, join(bin, `${Date.now()}-${path.split("/").pop()}`));
    });

  return {
    "workflows.subscribe": (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        const send = () => push({ workflows: [], runs: [], questions: [], definition: definition() });
        send();
        listeners.add(send);
        return () => listeners.delete(send);
      }),
    "workflows.counts": (_payload, { signal }) =>
      pushStream<unknown>(signal, (push) => {
        push({ needsYou: 0, active: 0, total: 0 });
        return () => {};
      }),
    "workflows.about": async () => ({ runs: [], questions: [] }),
    "workflows.get": async (payload) => noRun((payload as { runId: string }).runId),
    "workflows.answer": async (payload) => noRun((payload as { runId: string }).runId),
    "workflows.resume": async (payload) => noRun((payload as { runId: string }).runId),
    "workflows.cancel": async (payload) => noRun((payload as { runId: string }).runId),
    "workflows.getDefinition": async () => files(),
    "workflows.saveDefinition": async (payload) => {
      const { name, source } = payload as { name: string; source: string };
      const refused = badName(name);
      if (refused) return refused;
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, name), source);
      changed();
      return { changed: true, problems: [{ message: NOT_RUN, file: name }] };
    },
    "workflows.deleteDefinition": async (payload) => {
      const { name } = payload as { name: string };
      const refused = badName(name);
      if (refused) return refused;
      const path = join(directory, name);
      if (!existsSync(path)) return { changed: false, problems: [] };
      trash(path);
      changed();
      return { changed: true, problems: [] };
    },
  };
}
