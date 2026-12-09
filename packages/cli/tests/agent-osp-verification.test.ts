// What a harness and Fleet rely on from osp reporting: a pinned execution id, and verdicts that arrive last.

import { describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ospForRun, spawnWorker } from "../src/agent-cli.ts";
import { executionId, ospHeaders, reportTask, reportTaskVerification, resolveOsp, validExecutionId } from "../src/agent/osp.ts";
import { OspSpans } from "../src/agent/osp-spans.ts";
import { AgentStore } from "../src/agent/store.ts";
import { runWorker } from "../src/agent/worker.ts";
import { toolCallChunks } from "../../session/src/mock-provider.ts";
import { scriptedProvider, workerDeps } from "./worker-harness.ts";

function capture() {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response("{}", { status: 202 });
  }) as unknown as typeof fetch;
  return { bodies, urls, fetchFn };
}

const target = { url: "http://osp", client: "fleet" };

describe("reportTaskVerification", () => {
  test("sends the flat contract and leaves absent fields out", async () => {
    const { bodies, urls, fetchFn } = capture();
    expect(await reportTaskVerification(target, "r1", { outcome: "failure", verifierStatus: "gate_failed", gateExitCode: 2, policyDenyCount: 3, pathDenyCount: 2, commandDenyCount: 1, repairRound: 0 }, fetchFn)).toBe(true);
    expect(urls).toEqual(["http://osp/_osp/task"]);
    expect(bodies[0]).toEqual({ execution_id: "openseek:r1", client: "fleet", status: "verified", task_outcome: "failure", verifier_status: "gate_failed", gate_exit_code: 2, policy_deny_count: 3, path_deny_count: 2, command_deny_count: 1, repair_round: 0 });
  });

  test("names every optional field as osp's contract spells it, and the repaired execution as given", async () => {
    const { bodies, fetchFn } = capture();
    await reportTaskVerification(target, "r2", { outcome: "failure", verifierStatus: "product_fail", reviewWrongCount: 1, reviewMisleadingCount: 2, reviewMinorCount: 3, repairRound: 1, repairedFromExecutionId: "ab:c:a:t" }, fetchFn);
    expect(bodies[0]).toMatchObject({ review_wrong_count: 1, review_misleading_count: 2, review_minor_count: 3, repair_round: 1, repaired_from_execution_id: "ab:c:a:t" });
  });

  test("does not throw when osp is down or unset", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await reportTaskVerification(target, "r", { outcome: "success", verifierStatus: "passed" }, boom)).toBe(false);
    expect(await reportTaskVerification(null, "r", { outcome: "success", verifierStatus: "passed" }, boom)).toBe(false);
  });
});

describe("OSP_EXECUTION_ID", () => {
  const url = "http://h:8002";

  test("is taken only when well formed", () => {
    expect(resolveOsp({ OSP_URL: url, OSP_EXECUTION_ID: "ab:c1:a:task-1" })?.executionId).toBe("ab:c1:a:task-1");
    for (const bad of ["has space", "a/b", "x".repeat(129), ""]) expect(validExecutionId(bad)).toBeUndefined();
    expect(resolveOsp({ OSP_URL: url, OSP_EXECUTION_ID: "has space" })).toEqual({ url, client: "openseek" });
    expect(validExecutionId("x".repeat(128))).toBe("x".repeat(128));
  });

  test("names the run in the header, the task report and the spans", async () => {
    const pinned = { url, client: "c", executionId: "ab:c1:a:t1" };
    expect(executionId("r", pinned)).toBe("ab:c1:a:t1");
    expect(ospHeaders("r", pinned)["X-Osp-Execution-Id"]).toBe("ab:c1:a:t1");
    const { bodies, fetchFn } = capture();
    await reportTask(pinned, "r", "running", {}, fetchFn);
    const spans = new OspSpans(pinned, "r", () => 0, fetchFn);
    spans.toolStart("t1", "bash", "call");
    await spans.flush();
    expect(bodies.map((b) => b.execution_id)).toEqual(["ab:c1:a:t1", "ab:c1:a:t1"]);
  });

  test("a worker sends it on every report", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp/w", prompt: "x" });
    const { bodies, fetchFn } = capture();
    const provider = scriptedProvider([{ chunks: toolCallChunks("submit_result", { status: "done", summary: "s" }, "c1") }]);
    await runWorker(run.id, workerDeps(store, provider, { osp: { url, client: "c", executionId: "ab:c1:b:t2" }, fetchFn }));
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(new Set(bodies.map((b) => b.execution_id))).toEqual(new Set(["ab:c1:b:t2"]));
  });

  test("the worker's own report goes out before the run turns terminal, so a verdict cannot be overwritten by it", async () => {
    const store = new AgentStore(":memory:");
    const run = store.createRun({ cwd: "/tmp/w", prompt: "x" });
    const statusAtReport: Array<string | undefined> = [];
    const fetchFn = (async (u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { status?: string };
      if (String(u).endsWith("/_osp/task") && body.status !== "running") statusAtReport.push(store.getRun(run.id)?.status);
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const provider = scriptedProvider([{ chunks: toolCallChunks("submit_result", { status: "done", summary: "s" }, "c1") }]);
    await runWorker(run.id, workerDeps(store, provider, { osp: { url, client: "c" }, fetchFn }));
    expect(statusAtReport).toEqual(["running"]);
    expect(store.getRun(run.id)?.status).toBe("completed");
  });

  test("spawnWorker passes on the run's own id and never the parent's, so fleet runs cannot share one", () => {
    const dir = mkdtempSync(join(tmpdir(), "osp-env-"));
    const dbPath = join(dir, "agent.sqlite");
    const store = new AgentStore(dbPath);
    const envs: Array<Record<string, string | undefined>> = [];
    const fakeSpawn = ((_cmd: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
      envs.push(opts.env);
      return { pid: 4242, unref() {} };
    }) as unknown as typeof spawn;
    const before = process.env.OSP_EXECUTION_ID;
    process.env.OSP_EXECUTION_ID = "from-parent";
    try {
      const plain = store.createRun({ cwd: dir, prompt: "a", policy: { sandbox: "off" } });
      const pinned = store.createRun({ cwd: dir, prompt: "b", policy: { sandbox: "off" }, env: { OSP_EXECUTION_ID: "ab:c:a:t" } });
      spawnWorker(store, plain.id, dbPath, fakeSpawn);
      spawnWorker(store, pinned.id, dbPath, fakeSpawn);
    } finally {
      if (before === undefined) delete process.env.OSP_EXECUTION_ID;
      else process.env.OSP_EXECUTION_ID = before;
      store.close();
    }
    expect(envs[0]?.OSP_EXECUTION_ID).toBeUndefined();
    expect(envs[1]?.OSP_EXECUTION_ID).toBe("ab:c:a:t");
  });

  test("ospForRun: the worker's target from the run's env, with the parent's id ignored", () => {
    const store = new AgentStore(":memory:");
    const before = process.env.OSP_EXECUTION_ID;
    process.env.OSP_EXECUTION_ID = "from-parent";
    const via = { OPENSEEK_PROVIDER: "vllm", OPENSEEK_BASE_URL: "http://h:8002/c/fleet-a/v1" };
    try {
      const row = (env: Record<string, string>, provider = "vllm") => store.createRun({ cwd: "/tmp", prompt: "p", provider, env });
      expect(ospForRun(row(via))).toEqual({ url: "http://h:8002", client: "fleet-a" });
      expect(ospForRun(row({ ...via, OSP_EXECUTION_ID: "ab:c:a:t" }))).toEqual({ url: "http://h:8002", client: "fleet-a", executionId: "ab:c:a:t" });
      expect(ospForRun(row({ ...via, OSP_URL: "off" }))).toBeNull();
      // Another provider's run is not reported, like its worker.
      expect(ospForRun(row(via, "openai"))).toBeNull();
    } finally {
      if (before === undefined) delete process.env.OSP_EXECUTION_ID;
      else process.env.OSP_EXECUTION_ID = before;
    }
  });
});
