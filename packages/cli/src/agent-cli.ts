// `openseek agent …` (AGENT-RUNTIME.md C8): dispatch background workers and
// inspect them. Workers are detached child processes running
// `openseek agent __worker <id>`; all state goes through the SQLite store.

import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultProvider, getProvider, providerApiKey } from "@openseek/provider";
import { checkCommand, COMMAND_RULE_IDS } from "@openseek/session";
import { defaultRegistry as defaultToolRegistry, setAgentSpawnDeps } from "@openseek/tool";
import { resolveContextWindow } from "./agent/context.ts";
import { WALL_CAP_FACTOR } from "./agent/deadline.ts";
import { type OspTarget, resolveOsp, validExecutionId } from "./agent/osp.ts";
import { deriveStatus, formatAge } from "./agent/status.ts";
import { buildSandboxSpec, type SandboxMode, type Wrapped, wrapSandbox } from "./agent/sandbox.ts";
import { AgentStore, defaultStorePath, type RunPolicy, type RunRow, runEnv, runPolicy, TERMINAL } from "./agent/store.ts";
import { WORKER_DIRECTIVE } from "./agent/submit-result.ts";
import { holdSurvivor, killNativeAgent, settleNativeAgent } from "./agent/native/kill.ts";
import { closeWorktree, continueBlocker, createWorktree, lastClosedTip, lastWorktree, WORKTREE_CLOSED_EVENT, WORKTREE_EVENT, type WorktreeInfo, worktreeDiff, worktreeOf } from "./agent/worktree.ts";
import { isNativeProvider, nativePolicyProblem, parseNativeModel, realAdapter, runNative } from "./agent/native/index.ts";
import { runWorker } from "./agent/worker.ts";
import { buildOneShotMessages, loadAgentsContext, loadCliConfig } from "./index.ts";
import { userMessage } from "./wire.ts";

export const AGENT_HELP = `openseek agent — background workers

  openseek agent run <prompt|-> [--cwd DIR] [--name N] [--model M] [--provider P]
                     [--max-steps N] [--timeout-min N] [--read-root DIR]… [--write-root DIR]…
                     [--allow-rule ID]… [--enable-rule ID]… [--deny-cmd GLOB]… [--sandbox auto|require|off]
                     [--wait] [--json]
  openseek agent list [--active] [--json]
  openseek agent status <id|name> [--json]
  openseek agent wait <id|name> [--timeout-sec N] [--json]
  openseek agent result <id|name> [--json]
  openseek agent tail <id|name> [-f]
  openseek agent send <id|name> <message|-> [--wait] [--json]
  openseek agent cancel <id|name> [--wait]   --wait: return once the worker is gone (up to 30 s)

Own branch per worker (replaces t3d): add --worktree --name N [--base REF] to \`agent run\`; --cwd is the repo.
The run works on branch agent/N in ~/.openseek/worktrees/<repo>/N.
  openseek agent diff <id|name> [--stat]      status, diff vs the base commit, untracked text files
  openseek agent close <id|name> [--force] [--delete-branch [--drop-unmerged]]
      removes the worktree; refuses on uncommitted/gitignored output or a busy run unless --force;
      --delete-branch only deletes a merged branch, --drop-unmerged discards unmerged agent commits

Providers that run an agent CLI on your own subscription instead of an OpenSeek model loop
(the CLI signs itself in; OpenSeek never reads its tokens):
  --provider claude [--model claude-opus-5-5]      Claude Code (claude -p stream-json; Bash in its sandbox)
  --provider codex  [--model <codex model>]        codex app-server (Codex's workspace-write sandbox)
  --provider acp    --model <agent>[/<model>]      ACP agent: grok, agy, or ~/.openseek/acp-agents.json
  --provider t3     --model codex|claude|grok[/M]  retired T3 Code: runs the same agent natively (old pipelines keep working)

Safety: workers run in YOLO mode behind a path policy, a command policy (blocks sudo, git push,
rm -rf of a root, curl|sh, publish/deploy, ssh, global installs, …; --allow-rule turns one off by
id; --enable-rule no-delete also blocks rm/trash/mv/git restore|checkout|clean|reset|stash) and an OS sandbox (sandbox-exec on macOS, bwrap on Linux) that only lets the process write its roots, temp and caches.

Store: $OPENSEEK_AGENT_DB or ~/.openseek/agent.sqlite. osp reporting: set OSP_URL (+ OSP_CLIENT).
OSP_EXECUTION_ID (with \`agent run\`, 1-128 of [A-Za-z0-9_.:-]) names that run in osp instead of openseek:<run id>.`;

interface Flags {
  positional: string[];
  values: Map<string, string[]>;
  bools: Set<string>;
}

const VALUE_FLAGS = new Set(["cwd", "name", "model", "provider", "max-steps", "timeout-min", "timeout-sec", "read-root", "write-root", "allow-rule", "enable-rule", "deny-cmd", "sandbox", "base"]);

const SANDBOX_MODES: readonly SandboxMode[] = ["auto", "require", "off"];

/** RunPolicy from `--allow-rule` / `--deny-cmd` / `--sandbox`; throws on an unknown id or mode. */
export function policyFromFlags(f: Flags): RunPolicy {
  const allowRules = f.values.get("allow-rule") ?? [];
  const unknown = allowRules.filter((r) => !COMMAND_RULE_IDS.includes(r));
  if (unknown.length) throw new Error(`unknown --allow-rule ${unknown.join(", ")} (known: ${COMMAND_RULE_IDS.join(", ")})`);
  const enableRules = f.values.get("enable-rule") ?? [];
  const unknownOn = enableRules.filter((r) => !COMMAND_RULE_IDS.includes(r));
  if (unknownOn.length) throw new Error(`unknown --enable-rule ${unknownOn.join(", ")} (known: ${COMMAND_RULE_IDS.join(", ")})`);
  const sandbox = one(f, "sandbox") ?? (f.bools.has("no-sandbox") ? "off" : undefined);
  if (sandbox !== undefined && !SANDBOX_MODES.includes(sandbox as SandboxMode)) throw new Error(`--sandbox must be auto|require|off, got ${sandbox}`);
  const denyCommands = f.values.get("deny-cmd") ?? [];
  return {
    ...(allowRules.length ? { allowRules } : {}),
    ...(enableRules.length ? { enableRules } : {}),
    ...(denyCommands.length ? { denyCommands } : {}),
    ...(sandbox ? { sandbox: sandbox as SandboxMode } : {}),
  };
}

export function parseAgentFlags(argv: string[]): Flags {
  const out: Flags = { positional: [], values: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--") && VALUE_FLAGS.has(a.slice(2))) {
      const k = a.slice(2);
      out.values.set(k, [...(out.values.get(k) ?? []), argv[++i] ?? ""]);
    } else if (a === "-f") out.bools.add("follow");
    else if (a.startsWith("--") && a.length > 2) out.bools.add(a.slice(2));
    else out.positional.push(a);
  }
  return out;
}

const one = (f: Flags, k: string): string | undefined => f.values.get(k)?.at(-1);
const num = (f: Flags, k: string): number | undefined => {
  const v = one(f, k);
  const n = v === undefined ? Number.NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

async function textArg(parts: string[]): Promise<string> {
  if (parts.length === 1 && parts[0] === "-") return (await Bun.stdin.text()).trim();
  return parts.join(" ").trim();
}

function view(row: RunRow, now = Date.now()) {
  const d = deriveStatus(row, now);
  const result = row.result_json ? JSON.parse(row.result_json) : null;
  return {
    id: row.id,
    name: row.name,
    status: d.status,
    flags: d.flags,
    outcome: row.outcome,
    cwd: row.cwd,
    model: row.model,
    turns: row.turns,
    tokens_in: row.tokens_in,
    tokens_out: row.tokens_out,
    active_tool: row.active_tool,
    idle: formatAge(d.idleMs),
    age: formatAge(now - row.created_at),
    error: row.error,
    result,
  };
}

function line(row: RunRow): string {
  const v = view(row);
  const flags = v.flags.length ? ` [${v.flags.join(",")}]` : "";
  const tool = v.active_tool ? ` tool=${v.active_tool}` : "";
  return `${v.id}  ${(v.name ?? "-").padEnd(16)} ${v.status}${flags}  turns=${v.turns}${tool}  idle=${v.idle}  ${v.cwd}`;
}

export function workerLogPath(runId: string, dbPath: string): string {
  return join(dirname(dbPath), "agent-logs", `${runId}.log`);
}

/** The parent's env without OSP_EXECUTION_ID: only the run's own env_json may name a run, or a Fleet daemon's runs would share one id. */
function inheritedEnv(): Record<string, string | undefined> {
  const { OSP_EXECUTION_ID: _ignored, ...env } = process.env;
  return env;
}

/**
 * Start a detached worker. It runs from the PARENT's cwd (so dev runs keep the
 * repo's bunfig preload and module resolution); the run's own cwd comes from
 * the store and is applied to tools. The pid is recorded right away so a
 * worker that dies before reporting is detected as orphaned.
 */
export function spawnWorker(store: AgentStore, runId: string, dbPath: string, spawnFn: typeof spawn = spawn): number | undefined {
  const logDir = join(dirname(dbPath), "agent-logs");
  mkdirSync(logDir, { recursive: true });
  const fd = openSync(workerLogPath(runId, dbPath), "a");
  const entry = process.argv[1];
  const row = store.getRun(runId);
  const native = isNativeProvider(row?.provider);
  const base = [process.execPath, ...process.execArgv, ...(entry ? [entry] : []), "agent", native ? "__nativeworker" : "__worker", runId];
  let wrapped: Wrapped = { argv: base, sandboxed: false };
  if (row && native) {
    // The worker only drives the agent CLI; the CLI's own sandbox / permission answers bound what the agent does.
    store.appendEvent(runId, "sandbox", { sandboxed: false, note: `${row.provider} runner: the agent CLI runs with its own sandbox and permissions, not OpenSeek's` });
  } else if (row) {
    const writePaths = runPolicy(row).writePaths;
    const spec = buildSandboxSpec({ cwd: row.cwd, writeRoots: JSON.parse(row.write_roots_json), dbPath, ...(writePaths ? { writePaths } : {}) });
    try {
      wrapped = wrapSandbox(base, runPolicy(row).sandbox ?? "auto", spec);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      store.updateRun(runId, { status: "failed", ended_at: Date.now(), error });
      store.appendEvent(runId, "status", { status: "failed", error });
      closeSync(fd);
      return undefined;
    }
    store.appendEvent(runId, "sandbox", { sandboxed: wrapped.sandboxed, ...(wrapped.note ? { note: wrapped.note } : {}) });
  }
  const [cmd, ...args] = wrapped.argv as [string, ...string[]];
  const child = spawnFn(cmd, args, {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...inheritedEnv(), ...(row ? runEnv(row) : {}), OPENSEEK_AGENT_DB: dbPath, ...(wrapped.sandboxed ? { OPENSEEK_SANDBOXED: "1" } : {}) },
  });
  child.unref();
  closeSync(fd);
  if (child.pid) store.updateRun(runId, { pid: child.pid });
  return child.pid;
}

/** Mark a run whose worker process vanished as failed (points at its log). */
/** Ask a run's worker to stop: SIGTERM, which it records as cancelled. A run with no live worker is marked here. */
export function cancelRun(store: AgentStore, row: RunRow): void {
  if (row.pid) {
    try {
      process.kill(row.pid, "SIGTERM");
    } catch (e) {
      // EPERM means it is alive and not ours to stop: that must not read as "gone".
      if ((e as NodeJS.ErrnoException).code === "EPERM") throw e;
      // The worker is gone; a native agent it started may not be.
      if (isNativeProvider(row.provider) && !settleNativeAgent(store, row, "cancelled; worker gone")) return;
      store.updateRun(row.id, { status: "cancelled", ended_at: Date.now(), error: "worker gone" });
    }
  } else {
    if (isNativeProvider(row.provider) && !settleNativeAgent(store, row, "cancelled")) return;
    store.updateRun(row.id, { status: "cancelled", ended_at: Date.now() });
  }
}

const CANCEL_WAIT_MS = 30_000;

/** For a worker that can no longer act on a signal. Its process group's tools are not reached: only the worker knows them. */
export function killWorker(store: AgentStore, row: RunRow, status: "cancelled" | "failed", error: string): RunRow {
  try {
    if (row.pid) process.kill(row.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  // A native agent runs in its own process group: it would outlive its worker.
  if (isNativeProvider(row.provider) && !killNativeAgent(store, row)) {
    holdSurvivor(store, row.id, error);
    store.appendEvent(row.id, "killed", { status: "blocked", error });
    return store.getRun(row.id) ?? row;
  }
  store.updateRun(row.id, { status, outcome: "failure", ended_at: Date.now(), error, active_tool: null });
  store.appendEvent(row.id, "killed", { status, error });
  return store.getRun(row.id) ?? row;
}


/** The run's final status once its worker has gone, or null if it did not within the limit. A dead worker counts: it will not write again. */
export async function waitForRunEnd(store: AgentStore, id: string, limitMs = CANCEL_WAIT_MS, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<string | null> {
  for (let waited = 0; ; waited += 200) {
    const run = store.getRun(id);
    if (!run) return "gone";
    if (TERMINAL.has(run.status)) return run.status;
    if (deriveStatus(run).orphaned) {
      if (isNativeProvider(run.provider) && !settleNativeAgent(store, run, "worker gone")) return "worker gone; agent survived (held as blocked)";
      return "worker gone";
    }
    if (waited >= limitMs) return null;
    await sleep(200);
  }
}

export function reapOrphan(store: AgentStore, row: RunRow, dbPath: string): RunRow {
  if (TERMINAL.has(row.status) || !deriveStatus(row).orphaned) return row;
  const log = workerLogPath(row.id, dbPath);
  if (isNativeProvider(row.provider) && !killNativeAgent(store, row)) {
    holdSurvivor(store, row.id, `worker exited unexpectedly; log: ${log}`);
    return store.getRun(row.id) ?? row;
  }
  store.updateRun(row.id, { status: "failed", ended_at: Date.now(), error: `worker exited unexpectedly; log: ${log}` });
  store.appendEvent(row.id, "status", { status: "failed", error: "worker exited unexpectedly", log });
  return store.getRun(row.id) ?? row;
}

/** Append a user turn to a finished run and relaunch its worker (agent send / fleet carry). */

export function continueRun(store: AgentStore, row: RunRow, text: string, dbPath: string): void {
  const blocker = continueBlocker(store, row);
  if (blocker) {
    store.updateRun(row.id, { status: "failed", ended_at: Date.now(), error: `cannot continue: ${blocker}` });
    store.appendEvent(row.id, "status", { status: "failed", error: `cannot continue: ${blocker}` });
    return;
  }
  // Never start a second agent in the cwd while the previous turn's agent may still run.
  if (isNativeProvider(row.provider) && !settleNativeAgent(store, row, "previous agent still running; follow-up not sent")) return;
  const msgs = row.messages_json ? JSON.parse(row.messages_json) : [];
  msgs.push(userMessage(text));
  store.updateRun(row.id, { status: "queued", pid: null, messages_json: JSON.stringify(msgs), result_json: null, outcome: null, ended_at: null, error: null });
  store.appendEvent(row.id, "user", { text: text.slice(0, 4000) });
  spawnWorker(store, row.id, dbPath);
}

async function waitFor(store: AgentStore, id: string, timeoutMs: number, dbPath = defaultStorePath()): Promise<RunRow | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let row = store.getRun(id);
    if (row) row = reapOrphan(store, row, dbPath);
    if (!row || TERMINAL.has(row.status)) return row;
    if (Date.now() > deadline) return row;
    await Bun.sleep(1000);
  }
}

function printResult(row: RunRow, json: boolean): number {
  const v = view(row);
  if (json) {
    console.log(JSON.stringify(v));
  } else {
    console.log(line(row));
    if (v.error) console.log(`error: ${v.error}`);
    if (v.result?.summary) console.log(`\n${v.result.summary}`);
    if (v.result?.details) console.log(`\n${v.result.details}`);
  }
  return row.status === "completed" ? 0 : row.status === "running" || row.status === "queued" ? 3 : 1;
}

/**
 * What a run talks to. The configured key and base URL belong to the configured provider: another provider
 * gets its own key from the environment and its default URL, so the key is never sent to the wrong host.
 */
export function workerModelConfig(row: Pick<RunRow, "provider" | "model">, config: { provider: string; model: string; apiKey?: string | undefined; baseURL?: string | undefined }, env: Record<string, string | undefined>) {
  const provider = (row.provider ? getProvider(row.provider) : getProvider(config.provider)) ?? defaultProvider();
  const own = provider.id === config.provider;
  return {
    provider,
    own,
    model: row.model ?? (own ? config.model : provider.defaultModel),
    apiKey: own ? config.apiKey : providerApiKey(provider.id, env),
    baseURL: own ? config.baseURL : undefined,
  };
}

/** Where a run's worker reports, worked out outside that worker (Fleet's verdicts). */
export function ospForRun(row: RunRow): OspTarget | null {
  const env = { ...inheritedEnv(), ...runEnv(row) };
  if (isNativeProvider(row.provider)) return nativeOsp(row.cwd, env);
  const { baseURL, own } = workerModelConfig(row, loadCliConfig(row.cwd, { env }), env);
  return own ? resolveOsp(env, baseURL) : null;
}

/**
 * Claude Code PreToolUse hook for native claude runs: the Bash command on stdin is checked against the run's
 * command policy (OPENSEEK_CMD_POLICY). Exit 2 blocks the call and hands the reason back to the agent.
 */
async function cmdCheck(): Promise<number> {
  let policy: { cwd?: string; allowRules?: string[]; enableRules?: string[]; denyCommands?: string[] };
  let command = "";
  let hookCwd: string | undefined;
  let toolUseId = "";
  try {
    policy = JSON.parse(process.env.OPENSEEK_CMD_POLICY ?? "") as typeof policy;
    const input = JSON.parse(await Bun.stdin.text()) as { tool_input?: { command?: unknown }; cwd?: unknown; tool_use_id?: unknown };
    command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
    if (typeof input.tool_use_id === "string") toolUseId = input.tool_use_id;
    // Judge cwd-relative rules from where the shell really is (the agent may have cd'd), roots stay the run's cwd.
    if (typeof input.cwd === "string" && input.cwd) hookCwd = input.cwd;
  } catch (e) {
    console.error(`openseek command policy: cannot read the hook input (${(e as Error).message}); refusing`);
    return 2;
  }
  const runCwd = policy.cwd ?? process.cwd();
  const hit = command ? checkCommand(command, { cwd: hookCwd ?? runCwd, roots: [runCwd], allowRules: policy.allowRules ?? [], enableRules: policy.enableRules ?? [], denyCommands: policy.denyCommands ?? [] }) : null;
  // Proof for the adapter that THIS call was checked, written after the decision (a check that times out midway
  // leaves no line). The adapter holds the run if a Bash call that ran has no line.
  if (process.env.OPENSEEK_CMD_LOG && toolUseId) {
    try {
      appendFileSync(process.env.OPENSEEK_CMD_LOG, `${toolUseId} ${hit ? "deny" : "allow"}\n`);
    } catch {
      // the adapter then finds the call unchecked and holds the run
    }
  }
  if (!hit) return 0;
  console.error(hit.message);
  return 2;
}




/**
 * `agent close`: stop what still runs in the worktree (only with --force for a busy run), then remove the worktree
 * (refusing on unharvested output unless --force) and optionally its branch (merged only, unless --drop-unmerged).
 */
async function closeRun(store: AgentStore, row: RunRow, f: Flags, dbPath: string): Promise<number> {
  let w = worktreeOf(store, row.id);
  let branchOnly: string | undefined;
  if (!w) {
    // Already closed: only the branch it kept may still be deleted (--delete-branch [--drop-unmerged]), and only
    // while it still points where it did at close time.
    const last = lastWorktree(store, row.id);
    branchOnly = lastClosedTip(store, row.id);
    if (last && f.bools.has("delete-branch") && branchOnly) w = last;
    else {
      console.error(`agent close: ${row.id} has no open worktree`);
      return 2;
    }
  }
  const force = f.bools.has("force");
  let cur = reapOrphan(store, store.getRun(row.id) ?? row, dbPath);
  if (!TERMINAL.has(cur.status)) {
    if (!force) {
      console.error(`agent close: ${cur.id} is ${cur.status}; \`agent cancel\` it first or pass --force`);
      return 2;
    }
    cancelRun(store, cur);
    if (!(await waitForRunEnd(store, cur.id))) cur = killWorker(store, cur, "cancelled", "closed with --force");
    cur = store.getRun(cur.id) ?? cur;
  }
  // The agent of the last turn must be gone before its cwd is removed.
  if (isNativeProvider(cur.provider) && !killNativeAgent(store, cur) && !force) {
    console.error("agent close: the agent process could not be stopped; stop it, or pass --force to remove the worktree anyway");
    return 1;
  }
  try {
    const r = closeWorktree(w, {
      force,
      deleteBranch: f.bools.has("delete-branch"),
      dropUnmerged: f.bools.has("drop-unmerged"),
      ...(branchOnly ? { branchOnly } : {}),
    });
    store.appendEvent(cur.id, WORKTREE_CLOSED_EVENT, { ...r });
    if (r.keptBranch) console.error(`agent close: keeping ${w.branch}: ${r.keptBranch}`);
    console.log(JSON.stringify({ id: cur.id, name: cur.name, closed: true, ...r }));
    return 0;
  } catch (e) {
    console.error(`agent close: ${(e as Error).message}`);
    return 1;
  }
}

/** osp for a native run: OSP_URL, else the osp proxy the configured (local) model goes through. */
function nativeOsp(cwd: string, env: Record<string, string | undefined>): OspTarget | null {
  return resolveOsp(env, loadCliConfig(cwd, { env }).baseURL);
}

async function nativeWorkerMain(store: AgentStore, id: string): Promise<number> {
  const row = store.getRun(id);
  if (!row) return 2;
  const ctl = new AbortController();
  process.on("SIGTERM", () => ctl.abort());
  process.on("SIGINT", () => ctl.abort());
  const status = await runNative(id, {
    store,
    adapter: realAdapter,
    signal: ctl.signal,
    osp: nativeOsp(row.cwd, process.env),
    // How the agent's hooks call back into this openseek; run from this worker's cwd (dev runs need the repo's bunfig).
    self: { argv: [process.execPath, ...process.execArgv, ...(process.argv[1] ? [process.argv[1]] : [])], cwd: process.cwd() },
  });
  return status === "completed" ? 0 : 1;
}

async function workerMain(store: AgentStore, id: string): Promise<number> {
  const row = store.getRun(id);
  if (!row) return 2;
  const config = loadCliConfig(row.cwd);
  const { provider, model, apiKey, baseURL, own } = workerModelConfig(row, config, process.env);
  const registry = defaultToolRegistry();
  const spawnDeps = { provider, model, tools: registry.toMap(), capability: provider.capability(model), apiKey, baseURL, cwd: row.cwd };
  setAgentSpawnDeps(spawnDeps);
  const ctl = new AbortController();
  process.on("SIGTERM", () => ctl.abort());
  process.on("SIGINT", () => ctl.abort());
  const status = await runWorker(id, {
    store,
    provider,
    model,
    apiKey,
    baseURL,
    contextWindow: await resolveContextWindow(provider.id, model, baseURL, provider.capability(model), { ...(apiKey ? { apiKey } : {}) }),
    tools: registry.toMap(),
    // The proxy telemetry headers are for the local server only.
    osp: own ? resolveOsp(process.env, baseURL) : null,
    signal: ctl.signal,
    onPolicy: (toolPolicy) => setAgentSpawnDeps({ ...spawnDeps, toolPolicy }),
    initialMessages: (r) => {
      const msgs = buildOneShotMessages(r.prompt, loadAgentsContext(r.cwd));
      msgs.splice(1, 0, { role: "system", content: [{ type: "text", text: WORKER_DIRECTIVE }] });
      return msgs;
    },
  });
  return status === "completed" ? 0 : 1;
}

export async function runAgentCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const f = parseAgentFlags(rest);
  const json = f.bools.has("json");
  if (!cmd || cmd === "help" || f.bools.has("help")) {
    console.log(AGENT_HELP);
    return 0;
  }
  if (cmd === "__cmdcheck") return cmdCheck();
  const dbPath = defaultStorePath();
  const store = new AgentStore(dbPath);
  try {
    if (cmd === "__worker") return await workerMain(store, f.positional[0] ?? "");
    if (cmd === "__nativeworker") return await nativeWorkerMain(store, f.positional[0] ?? "");
    if (cmd === "list") {
      const rows = store.listRuns(50, !f.bools.has("active"));
      if (json) console.log(JSON.stringify(rows.map((r) => view(r))));
      else for (const r of rows) console.log(line(r));
      return 0;
    }
    if (cmd === "run") {
      const prompt = await textArg(f.positional);
      if (!prompt) {
        console.error("agent run: empty prompt");
        return 2;
      }
      const cwd = resolve(one(f, "cwd") ?? process.cwd());
      const timeoutMin = num(f, "timeout-min");
      let policy: RunPolicy;
      try {
        policy = policyFromFlags(f);
      } catch (e) {
        console.error(`agent run: ${e instanceof Error ? e.message : String(e)}`);
        return 2;
      }
      const prov = one(f, "provider");
      if (isNativeProvider(prov)) {
        let target: string;
        try {
          target = parseNativeModel(prov, one(f, "model")).provider; // "t3" runs as the agent it names
        } catch (e) {
          console.error(`agent run: ${(e as Error).message}`);
          return 2;
        }
        const problem = nativePolicyProblem(target, policy);
        if (problem) {
          console.error(`agent run: ${problem}`);
          return 2;
        }
      }
      const rawId = process.env.OSP_EXECUTION_ID;
      const pinned = validExecutionId(rawId);
      if (rawId && !pinned) console.error("agent run: ignoring OSP_EXECUTION_ID: it must be 1-128 of [A-Za-z0-9_.:-]");
      // --worktree: the run gets its own branch agent/<name> in a fresh worktree of the repo at --cwd (after every
      // other check, so a refused run leaves no branch behind).
      let wt: WorktreeInfo | null = null;
      if (f.bools.has("worktree")) {
        try {
          wt = createWorktree(cwd, one(f, "name") ?? "", one(f, "base") ?? "HEAD");
        } catch (e) {
          console.error(`agent run: ${(e as Error).message}`);
          return 2;
        }
      }
      const row = store.createRun({
        cwd: wt ? join(wt.path, wt.sub ?? "") : cwd,
        prompt,
        ...(pinned ? { env: { OSP_EXECUTION_ID: pinned } } : {}),
        name: one(f, "name"),
        provider: one(f, "provider"),
        model: one(f, "model"),
        maxSteps: num(f, "max-steps"),
        timeoutMs: timeoutMin ? timeoutMin * 60_000 : undefined,
        readRoots: (f.values.get("read-root") ?? []).map((p) => resolve(p)),
        writeRoots: (f.values.get("write-root") ?? []).map((p) => resolve(p)),
        policy,
      });
      if (wt) store.appendEvent(row.id, WORKTREE_EVENT, { ...wt });
      const pid = spawnWorker(store, row.id, dbPath);
      if (!f.bools.has("wait")) {
        console.log(json ? JSON.stringify({ id: row.id, name: row.name, pid, ...(wt ? { worktree: wt.path, branch: wt.branch } : {}) }) : row.id);
        return 0;
      }
      const done = await waitFor(store, row.id, row.timeout_ms * WALL_CAP_FACTOR + 60_000);
      return done ? printResult(done, json) : 1;
    }

    const target = f.positional[0];
    const row = target ? store.findRun(target) : null;
    if (!row) {
      console.error(`agent ${cmd}: no such run: ${target ?? "(missing id)"}`);
      return 2;
    }
    if (cmd === "status") {
      const w = worktreeOf(store, row.id);
      if (json) console.log(JSON.stringify({ ...view(row), ...(w ? { worktree: w.path, branch: w.branch } : {}) }));
      else console.log(line(row) + (w ? `  worktree=${w.path} (${w.branch})` : ""));
      return 0;
    }
    if (cmd === "diff") {
      const w = worktreeOf(store, row.id);
      if (!w) {
        console.error(`agent diff: ${row.id} has no open worktree (start it with --worktree)`);
        return 2;
      }
      try {
        process.stdout.write(worktreeDiff(w, f.bools.has("stat")));
      } catch (e) {
        console.error(`agent diff: ${(e as Error).message}`);
        return 1;
      }
      return 0;
    }
    if (cmd === "close") return closeRun(store, row, f, dbPath);
    if (cmd === "result") return printResult(row, json);
    if (cmd === "wait") {
      const t = num(f, "timeout-sec");
      const done = await waitFor(store, row.id, t ? t * 1000 : 24 * 3600_000);
      return done ? printResult(done, json) : 1;
    }
    if (cmd === "tail") {
      let seq = 0;
      for (;;) {
        for (const e of store.events(row.id, seq)) {
          seq = e.seq;
          console.log(`${new Date(e.ts).toISOString()} #${e.seq} ${e.kind} ${e.data_json}`);
        }
        const cur = store.getRun(row.id);
        if (!f.bools.has("follow") || !cur || TERMINAL.has(cur.status)) return 0;
        await Bun.sleep(1000);
      }
    }
    if (cmd === "cancel") {
      if (TERMINAL.has(row.status)) {
        console.log(`${row.id} already ${row.status}`);
        return 0;
      }
      cancelRun(store, row);
      // Held by us (holdSurvivor), not an agent that itself reported blocked.
      const held = (id: string) => {
        try {
          return (JSON.parse(store.getRun(id)?.result_json ?? "{}") as { agentAlive?: boolean }).agentAlive === true;
        } catch {
          return false;
        }
      };
      if (held(row.id)) {
        console.error(`${row.id} held as blocked: ${store.getRun(row.id)?.error ?? "agent could not be stopped"}`);
        return 1;
      }
      if (!f.bools.has("wait")) {
        console.log(`${row.id} cancel requested`);
        return 0;
      }
      const ended = await waitForRunEnd(store, row.id);
      if (ended) {
        console.log(`${row.id} ${ended}`);
        return held(row.id) ? 1 : 0;
      }
      const killed = killWorker(store, row, "cancelled", `worker ignored SIGTERM for ${CANCEL_WAIT_MS / 1000}s and was killed`);
      console.log(killed.status === "cancelled" ? `${row.id} cancelled (worker killed after ${CANCEL_WAIT_MS / 1000}s)` : `${row.id} ${killed.status}: ${killed.error ?? ""}`);
      return killed.status === "cancelled" ? 0 : 1;
    }
    if (cmd === "send") {
      if (!TERMINAL.has(row.status) && !deriveStatus(row).orphaned) {
        console.error(`agent send: ${row.id} is ${row.status}; wait for it first`);
        return 2;
      }
      const text = await textArg(f.positional.slice(1));
      if (!text) {
        console.error("agent send: empty message");
        return 2;
      }
      const blocker = continueBlocker(store, row);
      if (blocker) {
        console.error(`agent send: ${row.id} cannot be continued: ${blocker}`);
        return 2;
      }
      continueRun(store, row, text, dbPath);
      if (store.getRun(row.id)?.status !== "queued") {
        console.error(`agent send: not sent: ${store.getRun(row.id)?.error ?? "the previous agent could not be stopped"}`);
        return 1;
      }
      if (!f.bools.has("wait")) {
        console.log(row.id);
        return 0;
      }
      const done = await waitFor(store, row.id, row.timeout_ms * WALL_CAP_FACTOR + 60_000);
      return done ? printResult(done, json) : 1;
    }
    console.error(`agent: unknown command '${cmd}'\n\n${AGENT_HELP}`);
    return 2;
  } finally {
    store.close();
  }
}
