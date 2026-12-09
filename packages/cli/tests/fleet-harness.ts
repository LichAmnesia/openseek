import { AgentStore } from "../src/agent/store.ts";
import type { GateResult } from "../src/fleet/gate.ts";
import { FleetLedger } from "../src/fleet/ledger.ts";
import { type LoadedPipeline, type PipelineDef, validatePipeline } from "../src/fleet/pipeline.ts";
import { type Launcher, Scheduler, type SchedulerDeps } from "../src/fleet/scheduler.ts";

export function pipeline(over: Partial<PipelineDef> = {}): LoadedPipeline {
  const def = validatePipeline(
    {
      name: "t",
      cwd: "/tmp",
      seats: 2,
      stages: [
        { id: "build", prompt: "build {{job.id}} ({{job.title}})", gate: "test-{{job.id}}" },
        { id: "qa", prompt: "check {{job.id}}: {{prev.summary}}", role: "qa", repair: "build" },
      ],
      jobs: [{ id: "a", title: "Alpha" }, { id: "b", title: "Beta" }],
      ...over,
    },
    "/tmp",
  );
  return { def, path: "/tmp/p.json", rev: "r1" };
}

export interface Harness {
  sched: Scheduler;
  ledger: FleetLedger;
  agents: AgentStore;
  launched: Array<{ id: string; prompt: string; name?: string }>;
  continued: Array<{ id: string; text: string }>;
  /** Runs root's reject asked to cancel. Like SIGTERM, this does not end the run: the test does. */
  cancelled: string[];
  /** Set to make the next cancel fail. */
  cancelError: string | null;
  gates: string[];
  /** Every gate / fingerprint call with its cwd and the env the scheduler passed. */
  gateCalls: Array<{ cmd: string; cwd: string; env: Record<string, string> }>;
  gateResults: GateResult[];
  holds: string[];
  /** Injected clock (ms). */
  clock: number;
  backups: string[];
  /** Finish the job's current run with a submit_result payload, or fail it. */
  finish(jobId: string, r: { status?: string; summary?: string; details?: string } | "failed"): void;
  run(jobId: string): string;
  tick(): Promise<void>;
}

export function harness(
  p = pipeline(),
  ledger = new FleetLedger(":memory:"),
  agents = new AgentStore(":memory:"),
  extra: Partial<SchedulerDeps> = {},
): Harness {
  const h = { launched: [], continued: [], cancelled: [], cancelError: null, gates: [], gateCalls: [], gateResults: [], holds: [], clock: 1_000_000_000_000, backups: [] } as unknown as Harness;
  const launcher: Launcher = {
    agents,
    newRun(input) {
      const row = agents.createRun(input);
      agents.updateRun(row.id, { status: "running" });
      h.launched.push({ id: row.id, prompt: input.prompt, ...(input.name ? { name: input.name } : {}) });
      return row.id;
    },
    continueRun(id, text) {
      agents.updateRun(id, { status: "running", result_json: null });
      h.continued.push({ id, text });
    },
    cancel(id) {
      if (h.cancelError) throw new Error(h.cancelError);
      h.cancelled.push(id);
    },
    reap: (row) => row,
    killStalled(row, error) {
      agents.updateRun(row.id, { status: "failed", ended_at: h.clock, error });
      return agents.getRun(row.id) ?? row;
    },
  };
  const sched = new Scheduler(p, {
    ledger,
    launcher,
    runGate: async (cmd, cwd, env) => {
      h.gates.push(cmd);
      h.gateCalls.push({ cmd, cwd, env });
      return h.gateResults.shift() ?? { ok: true, code: 0, output: "ok", timedOut: false };
    },
    notify: (job, kind) => h.holds.push(`${job.job_id}:${kind}`),
    reload: async () => pipeline({ jobs: [{ id: "a" }, { id: "b" }, { id: "c" }] }),
    now: () => h.clock,
    backup: async (_cwd, ref, message) => {
      h.backups.push(`${ref} ${message}`);
      return "sha1";
    },
    ...extra,
  });
  sched.seed();
  Object.assign(h, {
    sched,
    ledger,
    agents,
    run: (jobId: string) => ledger.latestStageRun("t", jobId)?.run_id ?? "",
    finish(jobId: string, r: { status?: string; summary?: string; details?: string } | "failed") {
      const id = h.run(jobId);
      if (r === "failed") agents.updateRun(id, { status: "failed", error: "provider: 503" });
      else agents.updateRun(id, { status: "completed", result_json: JSON.stringify({ status: "done", summary: "ok", ...r }) });
    },
    // One "settle": tick, let async gates finish, tick again to dispatch what they unblocked.
    async tick() {
      await sched.tick();
      await sched.drain();
      await sched.tick();
    },
  });
  return h;
}

