// Adapted from pingdotgg/t3code apps/server/src/project/AgentSessionScanner.ts and
// AgentSessionImporter.ts @962ed9cb (MIT). See NOTICE.
// OpenSeek's take: Claude Code and Codex transcripts only, read straight from their homes. A scan
// groups sessions by working directory for the welcome page; an import turns a project's recent
// sessions into threads that resume the agent's own session on the next message.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

type AgentSessionSource = "claudeAgent" | "codex";

const TRANSCRIPT_PREFIX_BYTES = 32 * 1024;
const MAX_TRANSCRIPTS_PER_SOURCE = 5000;
const MAX_IMPORT_TRANSCRIPTS = 100;
const MAX_IMPORTED_MESSAGES = 200;
const MAX_IMPORT_FILE_BYTES = 32 * 1024 * 1024;
const RECENT_THREAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const trimBlankLines = (text: string) => text.replace(/^\s*\n/, "").trimEnd();

function extractText(content: unknown): string {
  if (typeof content === "string") return trimBlankLines(content);
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text?: string } =>
        typeof block === "object" &&
        block !== null &&
        ["text", "input_text", "output_text"].includes((block as { type?: string }).type ?? ""),
    )
    .map((block) => trimBlankLines(block.text ?? ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

const CODEX_TITLE_PREAMBLE =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:))+/;

// Where the run of sticky `block` matches at the start of `text` ends.
function leadingBlocksEnd(text: string, block: RegExp): number {
  let end = 0;
  while (block.test(text)) {
    end = block.lastIndex;
  }
  return end;
}

// Claude Code records its own UI as user turns: slash commands, `!` shell runs and
// their output, task notifications. Keep what the user typed, as they typed it.
function claudeUiOutputEnd(text: string): number {
  return leadingBlocksEnd(
    text,
    /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y,
  );
}

// Shell payloads can print closing tags verbatim, so a complete envelope is
// judged by its outer tags; prose after a quoted block stays visible.
function isClaudeShellOutput(text: string): boolean {
  if (text.startsWith("<bash-stderr>")) return text.endsWith("</bash-stderr>");
  if (!text.startsWith("<bash-stdout>")) return false;
  return (
    text.endsWith("</bash-stdout>") ||
    (text.endsWith("</bash-stderr>") && /<\/bash-stdout>\s*<bash-stderr>/.test(text))
  );
}

const CLAUDE_COMMAND_BLOCK = /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y;

/**
 * A slash command as typed. Its arguments may name the thread; a bare command
 * leaves that to a later prompt. Null for any other text.
 */
function claudeCommand(text: string): { readonly text: string; readonly titleText: string } | null {
  if (!/^<command-(?:name|message)>/.test(text)) return null;
  if (leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK) !== text.length) return null;
  const name =
    /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim() ||
    `/${/<command-message>([^<]*)<\/command-message>/.exec(text)?.[1]?.trim() ?? ""}`;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? "";
  return { text: args.length === 0 ? name : `${name} ${args}`, titleText: args };
}

// Claude Desktop injects this reminder into sessions without a chosen folder.
const CLAUDE_DESKTOP_SCRATCH_REMINDER =
  /^<system-reminder>\s*The user started this session without choosing a project folder, so your working directory is a scratch workspace the app created for it:[\s\S]*?<\/system-reminder>(?:\r?\n)?/;

/** What a Claude user turn shows the user typed, and the part of it that may name the thread. */
function claudeUserText(text: string): { readonly text: string; readonly titleText: string } {
  const reminder = CLAUDE_DESKTOP_SCRATCH_REMINDER.exec(text);
  if (reminder !== null) {
    const request = text.slice(reminder[0].length);
    return { text: request, titleText: request };
  }
  const outputEnd = claudeUiOutputEnd(text);
  if (
    outputEnd === text.length ||
    // Only Claude writes task notifications, sometimes with trailing markup of its own.
    text.startsWith("<task-notification>") ||
    isClaudeShellOutput(text) ||
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(text)
  ) {
    return { text: "", titleText: "" };
  }
  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text)?.[1];
  if (shellInput !== undefined) return { text: `!${shellInput}`, titleText: "" };
  return (
    claudeCommand(text) ?? {
      text,
      titleText: text.slice(outputEnd || leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK)),
    }
  );
}

function claudeVisibleText(record: TranscriptRecord) {
  const text = extractText(record.message?.content);
  return record.type === "user" ? claudeUserText(text) : { text, titleText: text };
}

/** Saved titles can be the raw markup of a user turn, such as the command that opened the session. */
function claudeTitle(title: unknown): string | undefined {
  const trimmed = typeof title === "string" ? title.trim() : "";
  if (!trimmed) return undefined;
  return claudeUserText(trimmed).text === trimmed ? trimmed : undefined;
}

// Agent-started sessions wrap the prompt in a `<wake reason=… current-time=…>`
// envelope; title them after the prompt inside it.
const WAKE_ENVELOPE = /^\s*<wake(?:\s[^>]*)?>([\s\S]*?)(?:<\/wake>|$)/;

// Claude Desktop project context can precede the actual request.
const CLAUDE_PROJECT_TITLE_PREAMBLE =
  /^<project id="chan_[^"\s]+" type="project">(?:[\s\S]*?<\/project>\s*|$)/;

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function deriveTitle(source: AgentSessionSource, text: string): string | undefined {
  const request = (
    source === "codex"
      ? text.replace(CODEX_TITLE_PREAMBLE, "")
      : source === "claudeAgent"
        ? text.replace(CLAUDE_PROJECT_TITLE_PREAMBLE, "")
        : text
  ).replace(WAKE_ENVELOPE, "$1");
  const line = request.trim().split("\n")[0] ?? "";
  if (line.length <= 100) return line.trim() || undefined;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let title = "";
  for (const { segment } of titleGraphemes.segment(line)) {
    if (title.length + segment.length > 100) break;
    title += segment;
  }
  return title.trim() || undefined;
}

interface TranscriptRecord {
  readonly type?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly timestamp?: string;
  readonly isSidechain?: boolean;
  readonly isMeta?: boolean;
  readonly isCompactSummary?: boolean;
  readonly aiTitle?: string;
  readonly customTitle?: string;
  readonly message?: { readonly role?: string; readonly content?: unknown; readonly model?: string };
  readonly payload?: {
    readonly type?: string;
    readonly id?: string;
    readonly cwd?: string;
    readonly role?: string;
    readonly content?: unknown;
    readonly message?: string;
    readonly model?: string;
  };
}

/** Where the agents keep their transcripts; CLAUDE_CONFIG_DIR / CODEX_HOME move them, as the CLIs do. */
export interface AgentHomes {
  readonly claude: string;
  readonly codex: string;
}

export function agentHomes(env: Record<string, string | undefined> = process.env): AgentHomes {
  return {
    claude: env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    codex: env.CODEX_HOME || join(homedir(), ".codex"),
  };
}

export interface TranscriptFile {
  readonly source: AgentSessionSource;
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface AgentSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface AgentSessionThread {
  readonly source: AgentSessionSource;
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<AgentSessionMessage>;
}

const isFile = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The newest transcripts of each agent, newest first, bounded per source. */
export function listTranscripts(homes: AgentHomes): TranscriptFile[] {
  const files: TranscriptFile[] = [];
  const add = (source: AgentSessionSource, filePath: string) => {
    const stat = isFile(filePath);
    if (stat?.isFile()) files.push({ source, filePath, mtimeMs: stat.mtimeMs, size: stat.size });
  };
  // Claude: projects/<slug>/<session-id>.jsonl (subagent transcripts live one level deeper).
  const claudeProjects = join(homes.claude, "projects");
  for (const slug of listDir(claudeProjects)) {
    for (const name of listDir(join(claudeProjects, slug))) {
      if (name.endsWith(".jsonl")) add("claudeAgent", join(claudeProjects, slug, name));
    }
  }
  // Codex: sessions/YYYY/MM/DD/rollout-*.jsonl.
  const walk = (dir: string, depth: number) => {
    for (const name of listDir(dir)) {
      const path = join(dir, name);
      if (depth < 3) walk(path, depth + 1);
      else if (name.startsWith("rollout-") && name.endsWith(".jsonl")) add("codex", path);
    }
  };
  walk(join(homes.codex, "sessions"), 0);
  const bySource = (source: AgentSessionSource) =>
    files
      .filter((file) => file.source === source)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_TRANSCRIPTS_PER_SOURCE);
  return [...bySource("claudeAgent"), ...bySource("codex")].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function parseLines(text: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (typeof value === "object" && value !== null) records.push(value as TranscriptRecord);
    } catch {
      // A torn last line while the agent writes, or a record this reader does not know.
    }
  }
  return records;
}

async function readPrefix(filePath: string, bytes: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The directory a transcript's session ran in, from its first records. */
export async function transcriptCwd(file: TranscriptFile): Promise<string | null> {
  const records = parseLines(await readPrefix(file.filePath, TRANSCRIPT_PREFIX_BYTES).catch(() => ""));
  for (const record of records) {
    const cwd = file.source === "codex" ? (record.type === "session_meta" ? record.payload?.cwd : undefined) : record.cwd;
    if (typeof cwd === "string" && cwd.trim()) return resolve(cwd.trim());
  }
  return null;
}

/** A whole transcript as a thread: the conversation's text messages, the newest 200. */
export function parseTranscript(file: TranscriptFile, contents: string): AgentSessionThread | null {
  const records = parseLines(contents);
  const fallback = new Date(file.mtimeMs).toISOString();
  const at = (value: string | undefined) => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isNaN(parsed) ? fallback : new Date(parsed).toISOString();
  };
  const messages: AgentSessionMessage[] = [];
  let sessionId = file.source === "claudeAgent" ? basename(file.filePath, ".jsonl") : "";
  let cwd: string | null = null;
  let title: string | undefined;
  let customTitle: string | undefined;
  let derived: string | undefined;
  let model: string | null = null;
  const push = (message: AgentSessionMessage, titleText = message.text) => {
    if (message.text.length === 0) return;
    if (derived === undefined && message.role === "user") derived = deriveTitle(file.source, titleText);
    messages.push(message);
    if (messages.length > MAX_IMPORTED_MESSAGES) messages.shift();
  };
  for (const record of records) {
    if (file.source === "codex") {
      if (record.type === "session_meta") {
        sessionId = record.payload?.id?.trim() || sessionId;
        cwd ??= record.payload?.cwd ? resolve(record.payload.cwd) : null;
      } else if (record.type === "turn_context" && typeof record.payload?.model === "string") {
        model = record.payload.model;
      } else if (record.type === "event_msg" && record.payload?.type === "user_message") {
        // What the user typed; the matching response_item also carries setup context.
        push({ role: "user", text: (record.payload.message ?? "").trim(), createdAt: at(record.timestamp) });
      } else if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "assistant"
      ) {
        push({ role: "assistant", text: extractText(record.payload.content), createdAt: at(record.timestamp) });
      }
      continue;
    }
    if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) continue;
    if (typeof record.sessionId === "string" && record.sessionId.trim()) sessionId = record.sessionId.trim();
    if (cwd === null && typeof record.cwd === "string" && record.cwd.trim()) cwd = resolve(record.cwd.trim());
    title = claudeTitle(record.aiTitle) ?? title;
    if (record.customTitle !== undefined) customTitle = claudeTitle(record.customTitle);
    if (record.type !== "user" && record.type !== "assistant") continue;
    const recordModel = record.message?.model?.trim();
    // Claude Code's model name for its own local errors, not one a resume can select.
    if (recordModel && recordModel !== "<synthetic>") model = recordModel;
    const visible = claudeVisibleText(record);
    push({ role: record.type, text: visible.text, createdAt: at(record.timestamp) }, visible.titleText);
  }
  if (!sessionId || cwd === null || !messages.some((message) => message.role === "user")) return null;
  return {
    source: file.source,
    sessionId,
    cwd,
    title: customTitle ?? title ?? derived ?? "Imported session",
    model,
    createdAt: messages[0]!.createdAt,
    updatedAt: messages[messages.length - 1]!.createdAt,
    messages,
  };
}

export interface ScannedProject {
  readonly path: string;
  readonly sources: AgentSessionSource[];
  readonly threadCount: number;
  readonly lastActiveAtMs: number;
  readonly transcripts: TranscriptFile[];
}

/** Sessions grouped by the directory they ran in, for directories that still exist. */
export async function scanAgentSessions(homes: AgentHomes): Promise<ScannedProject[]> {
  const byPath = new Map<string, { sources: Set<AgentSessionSource>; transcripts: TranscriptFile[] }>();
  for (const file of listTranscripts(homes)) {
    const cwd = await transcriptCwd(file);
    if (cwd === null) continue;
    let entry = byPath.get(cwd);
    if (!entry) {
      entry = { sources: new Set(), transcripts: [] };
      byPath.set(cwd, entry);
    }
    entry.sources.add(file.source);
    entry.transcripts.push(file);
  }
  return [...byPath]
    .filter(([path]) => path !== homedir() && path !== "/" && existsSync(path))
    .map(([path, entry]) => ({
      path,
      sources: [...entry.sources],
      threadCount: entry.transcripts.length,
      lastActiveAtMs: Math.max(...entry.transcripts.map((file) => file.mtimeMs)),
      transcripts: entry.transcripts,
    }))
    .sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs);
}

/** A project's recent sessions (last 30 days, newest 100), parsed for import. */
export function recentThreads(project: ScannedProject, now = Date.now()): AgentSessionThread[] {
  return project.transcripts
    .filter((file) => now - file.mtimeMs <= RECENT_THREAD_WINDOW_MS && file.size <= MAX_IMPORT_FILE_BYTES)
    .slice(0, MAX_IMPORT_TRANSCRIPTS)
    .flatMap((file) => {
      const thread = parseTranscript(file, readFileSync(file.filePath, "utf8"));
      return thread && thread.cwd === project.path ? [thread] : [];
    });
}
