// Command surface for OpenSeek slash commands.

export type CommandCategory =
  | "session"
  | "config"
  | "auth"
  | "tools"
  | "git"
  | "agent"
  | "skills"
  | "diagnostics"
  | "ide"
  | "advanced";

export type CommandKind = "text" | "action";

/**
 * Result returned by a command handler.
 *  - "text"   → simple message to render in the TUI message log.
 *  - "action" → semantic action (e.g. clear-history, exit, switch-model)
 *               for the harness to interpret. `payload.action` is the verb.
 */
export interface CommandResult {
  kind: CommandKind;
  payload: {
    text?: string;
    action?: string;
    data?: unknown;
  };
}

/**
 * Minimal context handed to each command. Most fields are optional so commands
 * can be exercised in isolation under tests with `{}`.
 */
export interface CommandContext {
  cwd?: string;
  args?: string[];
  /** Mutable counters/state the command may inspect or update. */
  state?: Record<string, unknown>;
  /** Hook to mutate the active session message log (clear/compact). */
  session?: {
    messages?: unknown[];
    model?: string;
    effort?: "low" | "medium" | "high";
    mode?: "plan" | "agent" | "yolo";
    theme?: string;
    outputStyle?: string;
    vimEnabled?: boolean;
  };
  /** Surface for command handlers that need to spawn shell commands. */
  spawn?: (cmd: string[], opts?: { cwd?: string }) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>;
}

export interface Command {
  name: string;
  /** Extra names that resolve to this command (e.g. /resume → /sessions). */
  aliases?: readonly string[];
  description: string;
  category: CommandCategory;
  /** Must stay false for built-ins; the coverage gate enforces zero placeholders. */
  isStub: boolean;
  handle: (ctx: CommandContext) => Promise<CommandResult>;
}
