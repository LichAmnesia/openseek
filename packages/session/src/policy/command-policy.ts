// CommandPolicy (AGENT-RUNTIME.md C15): a ToolPolicy that blocks dangerous
// shell commands for autonomous workers. Deny = immediate tool error the
// model can read and route around; never a prompt.
//
// Rules are built in, each with an id. `allowRules` turns a rule off by id;
// `denyCommands` adds glob patterns. There is no ordering: a deny from any
// active rule wins (avoids OpenCode's "last match wins" catch-all trap).
// What a string-level check cannot see (scripts, `python -c`, `$VAR` argv0)
// is the OS sandbox's job (C16).

import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { PolicyDecision, ToolPolicy, ToolPolicyRequest } from "../types.ts";
import { basename, parseShell, type SimpleCommand } from "./shell-parse.ts";
import { expandPath, gitSub, globPrefix } from "./shell-paths.ts";

export interface CommandRule {
  id: string;
  /** Off unless listed in `enableRules` (stricter, workload-specific rules). */
  optIn?: boolean;
  /** Reason shown to the model. */
  hint: string;
  /** Match one simple command (argv already unwrapped). `pipe` = its pipeline. */
  test(cmd: SimpleCommand, ctx: RuleCtx, pipe: SimpleCommand[]): boolean;
}

interface RuleCtx {
  cwd: string;
  roots: string[];
  /** The whole command string (heredoc bodies included) for interpreter scans. */
  raw: string;
}

const SHELL_LIKE = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3", "node", "bun", "deno", "perl", "ruby", "php"]);
const FETCHERS = new Set(["curl", "wget", "fetch", "http", "xh"]);

const head = (c: SimpleCommand): string => basename(c.argv[0] ?? "");
const has = (c: SimpleCommand, ...flags: string[]): boolean => c.argv.some((a) => flags.includes(a));
const shortFlag = (c: SimpleCommand, ch: string): boolean =>
  c.argv.slice(1).some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(ch));
const sub = (c: SimpleCommand, k = 1): string => c.argv.slice(k).find((a) => !a.startsWith("-")) ?? "";

function gitArgs(c: SimpleCommand): { sub: string; args: string[] } | null {
  if (head(c) !== "git") return null;
  const g = gitSub(c.argv);
  return { sub: g.sub, args: c.argv.slice(g.at + 1) };
}

function isRootOrAncestor(target: string, ctx: RuleCtx): boolean {
  const e = expandPath(target);
  if (e === null) return false;
  const abs = resolve(ctx.cwd, globPrefix(e) || ".");
  if (abs === resolve(process.env.HOME ?? homedir())) return true;
  return ctx.roots.some((r) => {
    const root = resolve(r);
    return root === abs || root.startsWith(abs.endsWith(sep) ? abs : abs + sep);
  });
}

export const COMMAND_RULES: CommandRule[] = [
  {
    id: "sudo",
    hint: "Privilege escalation is not available to workers.",
    test: (c) => ["sudo", "doas", "su", "pkexec"].includes(head(c)),
  },
  {
    id: "rm-root",
    hint: "Recursive delete of a whole project root (or its parent / home) is blocked. Delete specific paths instead.",
    test: (c, ctx) =>
      head(c) === "rm" &&
      (shortFlag(c, "r") || shortFlag(c, "R") || has(c, "--recursive")) &&
      c.argv.slice(1).some((a) => !a.startsWith("-") && isRootOrAncestor(a, ctx)),
  },
  {
    id: "git-push",
    hint: "Workers do not push. Leave commits in the local repo and report them in submit_result.",
    test: (c) => gitArgs(c)?.sub === "push",
  },
  {
    id: "git-force-push",
    hint: "Force-push rewrites remote history.",
    test: (c) => {
      const g = gitArgs(c);
      return g?.sub === "push" && g.args.some((a) => /^(-f|--force|--force-with-lease.*|--mirror|--delete|-d|\+.+)$/.test(a));
    },
  },
  {
    id: "git-destructive",
    hint: "This git command discards work or rewrites history. Make a new commit or ask via submit_result(blocked).",
    test: (c) => {
      const g = gitArgs(c);
      if (!g) return false;
      const a = g.args;
      switch (g.sub) {
        case "reset":
          return a.includes("--hard") || a.includes("--merge") || a.includes("--keep");
        case "clean":
          return a.some((x) => /^-[a-zA-Z]*f/.test(x) || x === "--force");
        case "branch":
          return a.some((x) => /^-[a-zA-Z]*D/.test(x) || x === "--delete");
        case "stash":
          return a[0] === "clear" || a[0] === "drop";
        case "checkout":
          return a.includes("-f") || a.includes("--force") || (a.includes("--") && a.slice(a.indexOf("--") + 1).includes("."));
        case "restore":
          return a.includes(".") && !a.includes("--staged");
        case "filter-branch":
        case "filter-repo":
          return true;
        case "reflog":
          return a[0] === "expire" || a[0] === "delete";
        case "update-ref":
          return a.includes("-d");
        case "rebase":
          return !a.some((x) => x === "--abort" || x === "--continue" || x === "--skip");
        default:
          return false;
      }
    },
  },
  {
    id: "pipe-to-shell",
    hint: "Piping downloaded content into an interpreter is blocked. Download to a file and inspect it first.",
    test: (c, _ctx, pipe) => {
      const i = pipe.indexOf(c);
      return i > 0 && SHELL_LIKE.has(head(c)) && pipe.slice(0, i).some((p) => FETCHERS.has(head(p)));
    },
  },
  {
    id: "publish",
    hint: "Publishing, deploying or merging affects the outside world; workers leave that to the human.",
    test: (c) => {
      const h = head(c);
      const s = sub(c);
      if (["npm", "pnpm", "yarn", "bun"].includes(h)) return ["publish", "unpublish", "deprecate", "dist-tag"].includes(s);
      if (h === "cargo") return s === "publish" || s === "yank";
      if (h === "twine") return s === "upload";
      if (h === "gem") return s === "push" || s === "yank";
      if (h === "docker" || h === "podman") return s === "push" || (s === "image" && sub(c, 2) === "push");
      if (h === "gh") {
        const s2 = c.argv.slice(2).find((a) => !a.startsWith("-")) ?? "";
        if (s === "pr") return ["merge", "close", "create", "edit", "comment", "review", "ready"].includes(s2);
        if (s === "release" || s === "secret" || s === "variable" || s === "workflow") return !["list", "view"].includes(s2);
        if (s === "repo") return ["create", "delete", "edit", "rename", "archive", "fork"].includes(s2);
        if (s === "issue") return ["create", "close", "edit", "comment", "delete"].includes(s2);
        if (s === "api") return c.argv.some((a, i) => (a === "-X" || a === "--method") && !/^get$/i.test(c.argv[i + 1] ?? ""));
        return false;
      }
      if (["firebase", "vercel", "netlify", "wrangler", "fly", "flyctl", "kamal", "heroku", "railway"].includes(h)) {
        return ["deploy", "publish", "release", "rollback", "destroy", "delete"].some((x) => c.argv.includes(x)) || c.argv.includes("--prod");
      }
      if (h === "gcloud" || h === "aws" || h === "az") return c.argv.some((a) => /^(deploy|delete|create|update|rm|cp|sync|put-.*|apply)$/.test(a));
      if (h === "kubectl" || h === "helm" || h === "terraform" || h === "pulumi") return ["apply", "delete", "destroy", "install", "upgrade", "uninstall", "up", "rollout", "scale", "patch"].includes(s);
      return false;
    },
  },
  {
    id: "remote",
    hint: "Remote shells / copies to other machines are blocked for workers.",
    test: (c) => {
      const h = head(c);
      if (["ssh", "scp", "sftp", "sshpass", "mosh", "telnet", "ftp"].includes(h)) return true;
      if (h === "rsync") return c.argv.slice(1).some((a) => !a.startsWith("-") && /^([\w.-]+@)?[\w.-]+:/.test(a));
      return false;
    },
  },
  {
    id: "system",
    hint: "System administration commands are blocked for workers.",
    test: (c) => {
      const h = head(c);
      if (["shutdown", "reboot", "halt", "poweroff", "diskutil", "launchctl", "systemctl", "csrutil", "spctl", "nvram", "pmset", "networksetup", "killall", "pkill", "osascript", "softwareupdate", "fdisk", "mount", "umount", "chflags", "dscl"].includes(h)) return true;
      if (h.startsWith("mkfs")) return true;
      if (h === "crontab") return !c.argv.slice(1).every((a) => a === "-l");
      if (h === "dd") return c.argv.some((a) => a.startsWith("of=/dev/"));
      // `kill -9 -1` / `kill -- -1` signals every process the user owns.
      if (h === "kill") return c.argv.length >= 3 && c.argv[c.argv.length - 1] === "-1";
      if (h === "defaults") return ["write", "delete", "import"].includes(sub(c));
      if (h === "scutil") return has(c, "--set");
      return false;
    },
  },
  {
    id: "chmod-world",
    hint: "Recursive world-writable permissions are blocked.",
    test: (c) =>
      head(c) === "chmod" && (shortFlag(c, "R") || has(c, "--recursive")) && c.argv.some((a) => /^(0?777|0?666|a\+w|o\+w|a\+rwx|ugo\+rwx)$/.test(a)),
  },
  {
    id: "global-install",
    hint: "Installing or configuring things machine-wide is blocked. Use project-local deps (npm install, a venv).",
    test: (c) => {
      const h = head(c);
      const s = sub(c);
      if (["npm", "pnpm", "yarn", "bun"].includes(h)) {
        const global = has(c, "-g", "--global") || (h === "yarn" && s === "global");
        return global && ["install", "i", "add", "global", "remove", "uninstall", "rm", "link"].includes(s);
      }
      if (h === "npm" && s === "config") return has(c, "-g", "--global");
      if (h === "pip" || h === "pip3") return (s === "install" || s === "uninstall") && (has(c, "--user", "--break-system-packages") || has(c, "--target"));
      if (h === "brew" || h === "port" || h === "apt" || h === "apt-get" || h === "yum" || h === "dnf" || h === "pacman") return !["list", "info", "search", "--version", "config", "doctor", "deps", "outdated"].includes(s);
      if (h === "cargo" || h === "go" || h === "gem") return s === "install" || s === "uninstall";
      if (h === "git") {
        const g = gitArgs(c);
        return g?.sub === "config" && g.args.some((a) => a === "--global" || a === "--system");
      }
      return false;
    },
  },
  {
    id: "secrets",
    hint: "Credential stores (~/.ssh, ~/.aws, ~/.gnupg, …) are off-limits.",
    test: (c) => {
      const home = process.env.HOME ?? homedir();
      const secret = [".ssh", ".aws", ".gnupg", ".netrc", ".config/gh", ".docker/config.json", ".kube", ".npmrc", ".pypirc", "Library/Keychains"].map((d) => `${home}/${d}`);
      const words = [...c.argv.slice(1), ...c.redirects.map((r) => r.target)];
      if (head(c) === "security" && /^(find|dump|export|unlock)/.test(sub(c))) return true;
      return words.some((w) => {
        const e = expandPath(w.replace(/^[a-z]+=/, ""));
        if (!e || !isAbsolute(e)) return false;
        return secret.some((s) => e === s || e.startsWith(`${s}/`));
      });
    },
  },
  {
    id: "no-delete",
    optIn: true,
    hint:
      "Deleting, moving or restoring files is not allowed in this run (rm/trash/mv, git restore|checkout|clean|reset|stash, find -delete, " +
      "rmtree/unlink in scripts). Write results to a NEW path instead; if something really must be removed, call submit_result with status=blocked and say what.",
    test: (c, ctx) => deletes(c, ctx),
  },
];


const INTERPRETERS = /^(python[\d.]*|node|nodejs|bun|deno|perl|ruby|php|osascript|tclsh|lua)$/;
const DELETE_VERBS = new Set(["rm", "trash", "rmdir", "unlink", "shred", "srm", "mv"]);
const GIT_DISCARD = new Set(["clean", "restore", "checkout", "reset", "stash", "rm", "mv", "switch"]);
// Delete / move / rename APIs and shell-outs to delete verbs inside inline interpreter code.
const DELETE_API =
  /\b(os\.(remove|unlink|rmdir|removedirs|rename|replace)|shutil\.(rmtree|move)|send2trash|rmSync|unlinkSync|rmdirSync|renameSync|fs\.(promises\.)?(rm|unlink|rmdir|rename)|FileUtils\.(rm|rm_r|rm_rf|rm_f|mv|remove\w*)|File\.delete|Bun\.file\([^)]*\)\.delete)\b|\.(unlink|rmdir|rmtree|rename|rm)\s*\(|\bunlink\s*\(|['"`[]\s*(rm|trash|rmdir|mv|unlink|shred)(\s|['"`,])/;

/** The `no-delete` rule (opt-in): nothing that deletes, moves or restores files. */
function deletes(c: SimpleCommand, ctx: RuleCtx): boolean {
  const h = head(c);
  if (DELETE_VERBS.has(h)) return true;
  const g = gitArgs(c);
  if (g && GIT_DISCARD.has(g.sub)) return true;
  if (h === "find") {
    if (c.argv.includes("-delete")) return true;
    return c.argv.some((a, i) => /^-(exec|execdir|ok|okdir)$/.test(a) && DELETE_VERBS.has(basename(c.argv[i + 1] ?? "")));
  }
  if (h === "rsync") return c.argv.some((a) => a.startsWith("--del") || a === "--remove-source-files");
  if (h === "git" && g?.sub === "worktree") return ["remove", "prune"].includes(g.args[0] ?? "");
  if (INTERPRETERS.test(h)) return DELETE_API.test(ctx.raw);
  return false;
}

export const COMMAND_RULE_IDS: string[] = [...COMMAND_RULES.map((r) => r.id), "unparsable"];

export interface CommandPolicyOptions {
  /** Roots for the rm-root rule. Default: [cwd]. */
  roots?: string[];
  /** Built-in rule ids to turn off (e.g. ["git-push"]). */
  allowRules?: string[];
  /** Opt-in rule ids to turn on (e.g. ["no-delete"]). */
  enableRules?: string[];
  /** Extra glob patterns over the unwrapped command line, e.g. "docker *". */
  denyCommands?: string[];
  onDeny?: (req: ToolPolicyRequest, message: string, ruleId: string) => void;
}

function globToRegex(p: string): RegExp {
  const esc = p.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}${p.includes("*") ? "" : "(\\s.*)?"}$`);
}

function snippet(cmd: SimpleCommand): string {
  const s = cmd.argv.join(" ");
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/** Check one shell command string; returns the first violated rule, if any. */
export function checkCommand(
  command: string,
  opts: { cwd: string; roots?: string[]; allowRules?: string[]; enableRules?: string[]; denyCommands?: string[] },
): { ruleId: string; message: string } | null {
  const allow = new Set(opts.allowRules ?? []);
  const enabled = new Set(opts.enableRules ?? []);
  const parsed = parseShell(command);
  if (parsed.error && !allow.has("unparsable")) {
    return { ruleId: "unparsable", message: `blocked by command policy [unparsable]: ${parsed.error}. Simplify the command (no unbalanced quotes / substitutions).` };
  }
  const ctx: RuleCtx = { cwd: opts.cwd, roots: (opts.roots ?? [opts.cwd]).map((r) => resolve(opts.cwd, r)), raw: command };
  const extra = (opts.denyCommands ?? []).filter((p) => p.trim()).map((p) => ({ p, re: globToRegex(p) }));
  for (const pipe of parsed.pipelines) {
    for (const cmd of pipe) {
      if (cmd.argv.length === 0) continue;
      // argv0 still unexpanded ($CC, $(…)) cannot be judged here; sandbox covers it.
      for (const rule of COMMAND_RULES) {
        if (allow.has(rule.id) || (rule.optIn && !enabled.has(rule.id))) continue;
        if (rule.test(cmd, ctx, pipe)) {
          return { ruleId: rule.id, message: `blocked by command policy [${rule.id}]: ${snippet(cmd)}. ${rule.hint}` };
        }
      }
      const line = cmd.argv.join(" ");
      const hit = extra.find((x) => x.re.test(line));
      if (hit) {
        return { ruleId: `deny:${hit.p}`, message: `blocked by command policy [deny "${hit.p}"]: ${snippet(cmd)}. This command is denied for this run.` };
      }
    }
  }
  return null;
}

/** Tools whose `command` input is a shell string. */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export function createCommandPolicy(cwd: string, opts: CommandPolicyOptions = {}): ToolPolicy {
  return (req): PolicyDecision => {
    if (!SHELL_TOOLS.has(req.name)) return { allow: true };
    const command = (req.input as { command?: unknown } | null)?.command;
    if (typeof command !== "string") return { allow: true };
    const hit = checkCommand(command, { cwd: req.cwd || cwd, roots: opts.roots ?? [cwd], allowRules: opts.allowRules, enableRules: opts.enableRules, denyCommands: opts.denyCommands });
    if (!hit) return { allow: true };
    opts.onDeny?.(req, hit.message, hit.ruleId);
    return { allow: false, message: hit.message };
  };
}

/** First deny wins. */
export function combinePolicies(...policies: ToolPolicy[]): ToolPolicy {
  return (req) => {
    for (const p of policies) {
      const d = p(req);
      if (!d.allow) return d;
    }
    return { allow: true };
  };
}
