// `openseek fleet …` (FLEET.md v1): run a pipeline of jobs × stages on
// background agent workers, with gates, auto-retry, typed holds and root
// actions. State: ~/.openseek/fleet.sqlite (+ the agent store for workers).

import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cancelRun, continueRun, killWorker, ospForRun, reapOrphan, spawnWorker } from "./agent-cli.ts";
import { pidAlive } from "./agent/status.ts";
import { AgentStore, defaultStorePath } from "./agent/store.ts";
import { act, CONTROL_OPS, formatSnapshot, snapshot } from "./fleet/api.ts";
import { backupSnapshot } from "./fleet/backup.ts";
import { chromeBroker } from "./fleet/browser.ts";
import { endpointHolders, endpointKeys, normalizeEndpoint, setEndpointWorkers } from "./fleet/capacity.ts";
import { buildComparison, formatComparison, loadManifest, manifestStats } from "./fleet/compare.ts";
import { runDaemon } from "./fleet/daemon.ts";
import { drainWaits, formatWaits, type StopIo, watchDrain, watchExitNow } from "./fleet/drain.ts";
import { runDatasetCommand } from "./fleet/dataset-cli.ts";
import { runReplayCommand } from "./fleet/replay-cli.ts";
import { batchStagesOf, exportView } from "./fleet/export.ts";
import { runGate } from "./fleet/gate.ts";
import { defaultFleetPath, FleetLedger, JOB_OPS, type JobRow } from "./fleet/ledger.ts";
import { buildReport, formatReport, parseSince } from "./fleet/report.ts";
import { serveHttp, serveMcp } from "./fleet/serve.ts";
import { loadPipeline, type PipelineDef } from "./fleet/pipeline.ts";
import { type Launcher, Scheduler } from "./fleet/scheduler.ts";
import { gitSnapshots } from "./fleet/snapshot.ts";
import { FleetVerdicts } from "./fleet/verification.ts";
import { loadCliConfig } from "./index.ts";
import { formatAge } from "./agent/status.ts";

export const FLEET_HELP = `openseek fleet — run a pipeline (jobs × stages) on background workers

  openseek fleet up <pipeline.ts|.json> [--detach]   start (or resume) the pipeline daemon
  openseek fleet status [name] [--json]              seats, per-stage counts, holds, recent events
  openseek fleet jobs <name> [--status S] [--json]
  openseek fleet holds [name]                        held jobs, oldest first, with reasons
  openseek fleet act <name> <job> <resume|retry|skip|accept|reject> [--note "…"] [--rev N]
  openseek fleet pause|unpause|reload <name>
  openseek fleet stop <name> [--now|--cancel] [--no-wait]   drain: shows the runs it waits on, refreshed every 30 s;
                                                     --now: daemon exits at once, workers keep running, next up adopts them;
                                                     --cancel: cancel every worker, then drain (their jobs hold as cancelled)
  openseek fleet cancel-batch <name> [--reject] [--note "…"]   cancel the batch being built: integrator cancelled and members
                                                     held (or rejected) in one step; \`fleet pause\` first if no next batch should open
  openseek fleet tail <name> [job]                   recent fleet events
  openseek fleet report <name> [--since 24h] [--json] where the time went (down / paused / freeze / impl / QA / wasted / idle)
      [--compare <manifest.json> [--compare-seats N]]   side by side with an OB314 manifest over the same window
  openseek fleet export <name> [--format json|ob314-manifest] [--out FILE]
  openseek fleet dataset <pipeline> --format sft|dpo|grpo|all --output DIR [--holdout-ratio 0.2] [--seed 42] [--osp-content-db PATH]
                                                     training data from finished runs; <pipeline> also matches <pipeline>-*
  openseek fleet replay <jobs.jsonl> --pipeline NAME [--concurrency 1] [--limit N] [--force] [--work-dir DIR] [--output FILE]
                                                     label work done outside Fleet: gate on the before/after files, no model
  openseek fleet serve [--port 8788]                 HTTP API on 127.0.0.1 (+ SSE /v1/fleet/<name>/events)
  openseek fleet mcp                                 MCP server on stdio (fleet_status, fleet_holds, fleet_act, …)
  openseek fleet reserve --endpoint URL [--workers N] [--ttl 10m] [--owner NAME]
                                                     count non-Fleet workers against maxEndpointWorkers (0 clears; no --workers lists)

Pipeline file: { name, cwd, seats, stages:[{id, prompt, role?, writes?, batch?, gate?, fingerprint?, preflight?, browser?,
  retries?, repair?}], jobs:[{id,…}] | jobsFrom:{file, where}, backupRef?, maxDeletes?, envFailPauseAfter?, policy?,
  capacity?, kvBudgetTokens?, maxEndpointWorkers?, endpoint? }
Workers run with the no-delete rule on (no rm/trash/mv/git restore…) unless policy.allowRules has "no-delete".
See docs/FLEET.md. Holds can notify: FLEET_WEBHOOK_URL=https://… (POST JSON).`;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function positional(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--")) {
      if (["note", "status", "tick-ms", "rev", "since", "format", "out", "port", "compare", "compare-seats", "endpoint", "workers", "ttl", "owner", "output", "holdout-ratio", "seed", "osp-content-db", "pipeline", "concurrency", "limit", "work-dir"].includes(a.slice(2))) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

export function realLauncher(agents: AgentStore, agentDb: string): Launcher {
  return {
    agents,
    newRun(input) {
      const row = agents.createRun(input);
      spawnWorker(agents, row.id, agentDb);
      return row.id;
    },
    continueRun(runId, text) {
      const row = agents.getRun(runId);
      if (!row) throw new Error(`no such run ${runId}`);
      continueRun(agents, row, text, agentDb);
    },
    cancel(runId) {
      const row = agents.getRun(runId);
      if (row) cancelRun(agents, row);
    },
    reap: (row) => reapOrphan(agents, row, agentDb),
    killStalled: (row, error) => killWorker(agents, row, "failed", error),
  };
}

function webhook(pipeline: string) {
  const url = process.env.FLEET_WEBHOOK_URL;
  return (job: JobRow, kind: string, reason: string) => {
    if (!url) return;
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pipeline, job: job.job_id, kind, reason: reason.slice(0, 1000) }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  };
}

/**
 * `stop --now` kills gates in flight, and they run again after adoption. Yielding here would let a killed gate's callback
 * record a failure, spend an attempt and send a false note, so that path leaves without waiting: a verdict still on
 * its way is lost, and the ledger keeps the truth. Every other way out waits for the verdicts.
 */
export async function leaveDaemon(exitNow: boolean, verdicts: Pick<FleetVerdicts, "flush">, exit: (code: number) => void = process.exit): Promise<void> {
  if (exitNow) {
    exit(0);
    return;
  }
  await verdicts.flush();
}

async function up(argv: string[]): Promise<number> {
  const file = positional(argv)[0];
  if (!file) {
    console.error("fleet up: pipeline file required");
    return 2;
  }
  const loaded = await loadPipeline(file);
  const name = loaded.def.name;
  const fleetDb = defaultFleetPath();
  const ledger = new FleetLedger(fleetDb);
  const existing = ledger.daemon(name);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
    console.error(`fleet ${name} already running (pid ${existing.pid})`);
    ledger.close();
    return 1;
  }
  if (argv.includes("--detach")) {
    ledger.close();
    const logDir = join(dirname(fleetDb), "fleet-logs");
    mkdirSync(logDir, { recursive: true });
    const fd = openSync(join(logDir, `${name}.log`), "a");
    const entry = process.argv[1];
    const args = [...process.execArgv, ...(entry ? [entry] : []), "fleet", "up", resolve(file)];
    const child = spawn(process.execPath, args, { cwd: process.cwd(), detached: true, stdio: ["ignore", fd, fd], env: process.env });
    child.unref();
    console.log(`fleet ${name} started (pid ${child.pid}); log: ${join(logDir, `${name}.log`)}`);
    return 0;
  }

  const agentDb = defaultStorePath();
  const agents = new AgentStore(agentDb);
  const verdicts = new FleetVerdicts(ledger, agents, ospForRun);
  const sched = new Scheduler(loaded, {
    ledger,
    verdicts,
    launcher: realLauncher(agents, agentDb),
    runGate,
    notify: webhook(name),
    reload: () => loadPipeline(loaded.path),
    backup: backupSnapshot,
    snapshot: gitSnapshots,
    browser: chromeBroker(),
    ...providerEndpoint(loaded.def),
  });
  const added = sched.seed();
  try {
    await runDaemon({ ledger, agents, sched, added, tickMs: Number(flag(argv, "tick-ms") ?? 2000) });
    await leaveDaemon(sched.exitNow, verdicts);
  } finally {
    if (!sched.exitNow) await verdicts.flush();
    ledger.close();
    agents.close();
  }
  return 0;
}

/** The workers' base URL when the pipeline runs the configured provider; a different provider's URL is not known here. */
function providerEndpoint(def: PipelineDef): { endpoint: string } | Record<string, never> {
  try {
    const cfg = loadCliConfig(def.cwd);
    return cfg.baseURL && (!def.provider || def.provider === cfg.provider) ? { endpoint: cfg.baseURL } : {};
  } catch {
    return {};
  }
}

/** `fleet reserve`: hold (or list) endpoint slots for workers Fleet does not run. */
function reserve(ledger: FleetLedger, argv: string[]): number {
  const now = Date.now();
  const url = flag(argv, "endpoint");
  const workers = flag(argv, "workers");
  const show = (key: string) => {
    const holders = endpointHolders(ledger.db, key, now);
    const total = holders.reduce((a, h) => a + h.workers, 0);
    console.log(`${key}: ${total} worker(s)`);
    for (const h of holders) console.log(`  ${h.owner.padEnd(28)} ${String(h.workers).padStart(3)}  until ${new Date(h.expires_at).toISOString()}`);
  };
  if (workers === undefined) {
    const keys = url ? [normalizeEndpoint(url)] : endpointKeys(ledger.db, now);
    if (keys.length === 0) console.log("no endpoint workers registered");
    for (const k of keys) show(k);
    return 0;
  }
  const n = Number(workers);
  if (!url || !Number.isInteger(n) || n < 0) {
    console.error("usage: openseek fleet reserve --endpoint URL --workers N [--ttl 10m] [--owner NAME]");
    return 2;
  }
  let ttl: number;
  try {
    ttl = parseSince(flag(argv, "ttl") ?? "10m");
  } catch (e) {
    console.error(e instanceof Error ? e.message.replace("--since", "--ttl") : String(e));
    return 2;
  }
  const key = normalizeEndpoint(url);
  setEndpointWorkers(ledger.db, key, `ext:${flag(argv, "owner") ?? "external"}`, n, ttl, now);
  show(key);
  return 0;
}

async function stopFleet(ledger: FleetLedger, name: string, argv: string[]): Promise<number> {
  const now = argv.includes("--now");
  const agents = new AgentStore(defaultStorePath());
  try {
    const io: StopIo = {
      alive: () => {
        const d = ledger.daemon(name);
        return Boolean(d && d.pid > 0 && pidAlive(d.pid));
      },
      waits: () => drainWaits(ledger, agents, name),
      print: (line) => console.log(line),
      sleep: (ms) => Bun.sleep(ms),
      now: () => Date.now(),
    };
    if (!io.alive()) {
      const left = io.waits().filter((w) => w.state !== "probe"); // A probe dies with its daemon.
      console.log(`fleet ${name}: no daemon running, nothing to stop${left.length ? `; ${left.length} run(s) still going, the next \`fleet up\` adopts them:\n${formatWaits(left)}` : ""}`);
      return 0;
    }
    const cancel = argv.includes("--cancel");
    if (now && cancel) {
      console.error("use one of --now (workers keep running) and --cancel (workers are cancelled)");
      return 2;
    }
    const r = await act(ledger, name, { op: now ? "stop-now" : cancel ? "stop-cancel" : "stop", note: flag(argv, "note") ?? null });
    if (!r.ok) {
      console.error(r.error);
      return 2;
    }
    if (now) {
      const pid = ledger.daemon(name)?.pid ?? 0;
      try {
        if (pid > 0) process.kill(pid, "SIGUSR2"); // kill(0) would signal our own process group.
      } catch {
        // Already gone: nothing to wake.
      }
      return (await watchExitNow(name, io)) ? 0 : 1;
    }
    if (argv.includes("--no-wait")) {
      console.log(`queued stop for ${name}; waiting on:\n${formatWaits(io.waits())}`);
      return 0;
    }
    await watchDrain(name, io);
    return 0;
  } finally {
    agents.close();
  }
}

function pickName(ledger: FleetLedger, given?: string): string | null {
  if (given) return given;
  return ledger.daemons()[0]?.pipeline ?? null;
}

function status(ledger: FleetLedger, name: string, json: boolean): number {
  const snap = snapshot(ledger, name);
  if (!snap) {
    console.error(`no fleet named ${name}`);
    return 2;
  }
  console.log(json ? JSON.stringify(snap) : formatSnapshot(snap, formatAge));
  return 0;
}

export async function runFleetCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(FLEET_HELP);
    return 0;
  }
  if (cmd === "up") return await up(rest);
  const ledger = new FleetLedger(defaultFleetPath());
  if (cmd === "serve") {
    const port = Number(flag(rest, "port") ?? 8788);
    const srv = serveHttp(ledger, port);
    console.log(`fleet API on http://127.0.0.1:${srv.port}/v1/fleet${process.env.FLEET_API_TOKEN ? " (bearer token required)" : ""}`);
    await new Promise(() => {});
  }
  if (cmd === "mcp") {
    await serveMcp(ledger);
    ledger.close();
    return 0;
  }
  try {
    if (cmd === "reserve") return reserve(ledger, rest);
    const pos = positional(rest);
    if (cmd === "replay") {
      return await runReplayCommand(ledger, {
        jobsFile: pos[0],
        pipeline: flag(rest, "pipeline"),
        concurrency: flag(rest, "concurrency"),
        limit: flag(rest, "limit"),
        workDir: flag(rest, "work-dir"),
        output: flag(rest, "output"),
        force: rest.includes("--force"),
      });
    }
    if (cmd === "dataset") {
      const agents = new AgentStore(defaultStorePath());
      try {
        return await runDatasetCommand(ledger, agents, { pipeline: pos[0], format: flag(rest, "format"), output: flag(rest, "output"), holdoutRatio: flag(rest, "holdout-ratio"), seed: flag(rest, "seed"), contentDb: flag(rest, "osp-content-db") });
      } finally {
        agents.close();
      }
    }
    const json = rest.includes("--json");
    if (cmd === "status") {
      const name = pickName(ledger, pos[0]);
      if (!name) {
        console.log("no fleets yet — start one with: openseek fleet up <pipeline>");
        return 0;
      }
      return status(ledger, name, json);
    }
    const name = pickName(ledger, pos[0]);
    if (!name) {
      console.error(`fleet ${cmd}: no fleet name given and none known`);
      return 2;
    }
    if (cmd === "jobs") {
      const rows = ledger.jobs(name, flag(rest, "status") as JobRow["status"] | undefined);
      if (json) console.log(JSON.stringify(rows));
      else for (const j of rows) console.log(`${j.job_id.padEnd(16)} ${j.status.padEnd(8)} stage#${j.stage_index} rev=${j.rev} attempts=${j.attempts}${j.batch_id ? ` batch=${j.batch_id}` : ""} ${j.hold_kind ?? ""}`);
      return 0;
    }
    if (cmd === "holds") {
      const holds = ledger.jobs(name, "held").sort((a, b) => (a.held_at ?? 0) - (b.held_at ?? 0));
      if (holds.length === 0) console.log("no holds");
      for (const h of holds) console.log(`── ${h.job_id}  ${h.hold_kind}  ${formatAge(Date.now() - (h.held_at ?? 0))} ago\n${h.hold_reason ?? ""}\n`);
      return 0;
    }
    if (cmd === "tail") {
      for (const e of ledger.events(name, pos[1], 40).reverse()) console.log(`${new Date(e.ts).toISOString()} ${e.job_id ?? "-"} ${e.kind} ${e.data_json}`);
      return 0;
    }
    if (cmd === "stop") return await stopFleet(ledger, name, rest);
    if (cmd === "cancel-batch") {
      const r = await act(ledger, name, { op: rest.includes("--reject") ? "reject-batch" : "cancel-batch", note: flag(rest, "note") ?? null, waitMs: 15_000 });
      if (!r.ok) {
        console.error(r.error);
        return 2;
      }
      console.log(r.result ?? "queued (daemon not running or busy; applied on its next tick)");
      return 0;
    }
    if (CONTROL_OPS.includes(cmd as never)) {
      const r = await act(ledger, name, { op: cmd, note: flag(rest, "note") ?? null });
      console.log(r.ok ? `queued ${cmd} for ${name} (applied on the next tick)` : r.error);
      return r.ok ? 0 : 2;
    }
    if (cmd === "act") {
      const [, job, op] = pos;
      if (!job || !op || !JOB_OPS.includes(op as never)) {
        console.error(`usage: openseek fleet act <name> <job> <${JOB_OPS.join("|")}> [--note "…"] [--rev N]`);
        return 2;
      }
      const rev = flag(rest, "rev");
      const r = await act(ledger, name, { job, op, note: flag(rest, "note") ?? null, expected_rev: rev === undefined ? null : Number(rev), waitMs: 5000 });
      if (!r.ok) {
        console.error(r.error);
        return r.status === 409 ? 3 : 2;
      }
      console.log(r.result ? `${name}/${job} ${op}: ${r.result}` : `queued ${op} for ${name}/${job} (daemon applies it on its next tick)`);
      return 0;
    }
    if (cmd === "report") {
      const agents = new AgentStore(defaultStorePath());
      const r = buildReport(ledger, name, parseSince(flag(rest, "since")), Date.now(), agents);
      agents.close();
      if (!r) {
        console.error(`no events for ${name}`);
        return 2;
      }
      const manifest = flag(rest, "compare");
      if (!manifest) {
        console.log(json ? JSON.stringify(r) : formatReport(r));
        return 0;
      }
      const seats = flag(rest, "compare-seats");
      const cmp = buildComparison(r, manifestStats(loadManifest(manifest), manifest, r.window, seats === undefined ? undefined : Number(seats)));
      console.log(json ? JSON.stringify({ report: r, compare: cmp }) : `${formatReport(r)}\n\n${formatComparison(cmp)}`);
      return 0;
    }
    if (cmd === "export") {
      const view = exportView(ledger, name, flag(rest, "format") ?? "json", await batchStagesOf(ledger, name));
      const out = flag(rest, "out");
      if (out) {
        writeFileSync(out, `${JSON.stringify(view, null, 1)}\n`);
        console.log(`wrote ${out}`);
      } else console.log(JSON.stringify(view, null, 1));
      return 0;
    }
    console.error(`fleet: unknown command '${cmd}'\n\n${FLEET_HELP}`);
    return 2;
  } finally {
    ledger.close();
  }
}
