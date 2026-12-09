// @openseek/command — built-in slash commands.
//
// The set follows OpenCode's (docs/SLASH-COMMANDS.md) plus the OpenSeek extras
// that do real work. There are no placeholders: tests/coverage-gate.test.ts
// fails if a command stops being real.

export const PACKAGE_NAME = "@openseek/command";

export type {
  Command,
  CommandCategory,
  CommandContext,
  CommandKind,
  CommandResult,
} from "./types.ts";
export { CommandRegistry, createRegistry } from "./registry.ts";

import account from "./cmds/account.ts";
import addDir from "./cmds/add-dir.ts";
import agents from "./cmds/agents.ts";
import branch from "./cmds/branch.ts";
import breakCache from "./cmds/break-cache.ts";
import brief from "./cmds/brief.ts";
import clear from "./cmds/clear.ts";
import color from "./cmds/color.ts";
import commit from "./cmds/commit.ts";
import commitPushPr from "./cmds/commit-push-pr.ts";
import compact from "./cmds/compact.ts";
import config from "./cmds/config.ts";
import connect from "./cmds/connect.ts";
import context from "./cmds/context.ts";
import copy from "./cmds/copy.ts";
import cost from "./cmds/cost.ts";
import debug from "./cmds/debug.ts";
import details from "./cmds/details.ts";
import diff from "./cmds/diff.ts";
import doctor from "./cmds/doctor.ts";
import fleet from "./cmds/fleet.ts";
import editor from "./cmds/editor.ts";
import effort from "./cmds/effort.ts";
import env from "./cmds/env.ts";
import exit from "./cmds/exit.ts";
import exportCmd from "./cmds/export.ts";
import fast from "./cmds/fast.ts";
import files from "./cmds/files.ts";
import fork from "./cmds/fork.ts";
import help from "./cmds/help.ts";
import history from "./cmds/history.ts";
import init from "./cmds/init.ts";
import keybindings from "./cmds/keybindings.ts";
import logout from "./cmds/logout.ts";
import mcp from "./cmds/mcp.ts";
import memory from "./cmds/memory.ts";
import model from "./cmds/model.ts";
import newSession from "./cmds/new.ts";
import outputStyle from "./cmds/output-style.ts";
import permissions from "./cmds/permissions.ts";
import plan from "./cmds/plan.ts";
import plugin from "./cmds/plugin.ts";
import redo from "./cmds/redo.ts";
import rename from "./cmds/rename.ts";
import review from "./cmds/review.ts";
import session from "./cmds/session.ts";
import sessions from "./cmds/sessions.ts";
import share from "./cmds/share.ts";
import skills from "./cmds/skills.ts";
import src from "./cmds/src.ts";
import stats from "./cmds/stats.ts";
import status from "./cmds/status.ts";
import summary from "./cmds/summary.ts";
import tag from "./cmds/tag.ts";
import tasks from "./cmds/tasks.ts";
import theme from "./cmds/theme.ts";
import thinking from "./cmds/thinking.ts";
import timeline from "./cmds/timeline.ts";
import timestamps from "./cmds/timestamps.ts";
import undo from "./cmds/undo.ts";
import unshare from "./cmds/unshare.ts";
import upgrade from "./cmds/upgrade.ts";
import usage from "./cmds/usage.ts";
import variants from "./cmds/variants.ts";
import version from "./cmds/version.ts";
import vim from "./cmds/vim.ts";

import { createRegistry } from "./registry.ts";
import type { Command } from "./types.ts";

/** Alphabetical by name to keep the registry diff stable. */
export const builtinCommands: Command[] = [
  account,
  addDir,
  agents,
  branch,
  breakCache,
  brief,
  clear,
  color,
  commit,
  commitPushPr,
  compact,
  config,
  connect,
  context,
  copy,
  cost,
  debug,
  details,
  diff,
  doctor,
  fleet,
  editor,
  effort,
  env,
  exit,
  exportCmd,
  fast,
  files,
  fork,
  help,
  history,
  init,
  keybindings,
  logout,
  mcp,
  memory,
  model,
  newSession,
  outputStyle,
  permissions,
  plan,
  plugin,
  redo,
  rename,
  review,
  session,
  sessions,
  share,
  skills,
  src,
  stats,
  status,
  summary,
  tag,
  tasks,
  theme,
  thinking,
  timeline,
  timestamps,
  undo,
  unshare,
  upgrade,
  usage,
  variants,
  version,
  vim,
];

export function defaultRegistry() {
  return createRegistry(builtinCommands);
}
