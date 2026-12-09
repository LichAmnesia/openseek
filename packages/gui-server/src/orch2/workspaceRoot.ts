// The folder a project lives in, as the server stores it: absolute, `~` expanded once.
//
// The Add Project browser starts from `~/`, so a user who types an absolute path there sends
// `~//Users/me/app`; that is the absolute path, not a folder under the home directory.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export class WorkspaceRootError extends Error {}

export function normalizeWorkspaceRoot(input: string, home: string = homedir()): string {
  const raw = input.trim();
  let path = raw;
  if (raw === "~") {
    path = home;
  } else if (/^~[/\\]/.test(raw)) {
    const rest = raw.slice(2);
    path = isAbsolute(rest) ? rest : join(home, rest);
  }
  if (path === "" || !isAbsolute(path)) {
    throw new WorkspaceRootError(`Project folder must be an absolute path (got "${input}").`);
  }
  return resolve(path);
}
