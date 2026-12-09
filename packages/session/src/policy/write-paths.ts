// Stage write scope (OPEN-ISSUES R-6). Globs relative to the run's cwd: `**` crosses
// directories, `*` and `?` do not, and a pattern's match also covers what is under it.
// The regex source is plain enough for both JS and the macOS sandbox's regex filter.

import { isAbsolute, relative, sep } from "node:path";

export function writePathRegexSource(pattern: string): string {
  let out = "";
  const p = pattern.replace(/\/+$/, "");
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "*" && p[i + 1] === "*") {
      i += 1;
      if (p[i + 1] === "/") {
        out += "(.*/)?"; // `a/**/b` also matches a/b
        i += 1;
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^$()|[\]{}\\]/g, "\\$&");
  }
  return out;
}

/** Is `abs` inside `cwd` but outside every pattern? */
export function outsideWritePaths(abs: string, cwd: string, patterns: string[]): boolean {
  const rel = relative(cwd, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const path = rel.split(sep).join("/");
  return !patterns.some((p) => new RegExp(`^${writePathRegexSource(p)}(/.*)?$`).test(path));
}
