// Fleet HTTP API (FLEET.md §10) and MCP server (stdio) over the same ledger.
// Both are read/act front-ends: the daemon applies actions on its next tick.
// HTTP binds 127.0.0.1; set FLEET_API_TOKEN to require `Authorization: Bearer …`.

import { createInterface } from "node:readline";
import { formatAge } from "../agent/status.ts";
import { act, CONTROL_OPS, formatSnapshot, jobDetail, snapshot } from "./api.ts";
import { batchStagesOf, exportView } from "./export.ts";
import { type FleetLedger, JOB_OPS, type JobStatus } from "./ledger.ts";
import { buildReport, formatReport, parseSince } from "./report.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 1), { status, headers: { "content-type": "application/json" } });

export function fleetFetch(ledger: FleetLedger, token = process.env.FLEET_API_TOKEN) {
  return async (req: Request): Promise<Response> => {
    if (token && req.headers.get("authorization") !== `Bearer ${token}`) return json({ error: "unauthorized" }, 401);
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "v1" || parts[1] !== "fleet") return json({ error: "not found" }, 404);
    const name = parts[2];
    if (!name) return json({ fleets: ledger.daemons().map((d) => ({ name: d.pipeline, pid: d.pid, rev: d.pipeline_rev, seats: d.seats })) });
    const [, , , what, id, sub] = parts;
    if (req.method === "GET") {
      if (what === "status" || what === undefined) {
        const s = snapshot(ledger, name);
        return s ? json(s) : json({ error: `no fleet ${name}` }, 404);
      }
      if (what === "jobs" && !id) return json(ledger.jobs(name, (url.searchParams.get("status") as JobStatus | null) ?? undefined));
      if (what === "jobs" && id) {
        const d = jobDetail(ledger, name, id);
        return d ? json(d) : json({ error: `no job ${id}` }, 404);
      }
      if (what === "holds") return json(snapshot(ledger, name)?.holds ?? []);
      if (what === "batches") return json(ledger.batches(name));
      if (what === "report") {
        const r = buildReport(ledger, name, parseSince(url.searchParams.get("since") ?? "24h"));
        return r ? json(r) : json({ error: "no events yet" }, 404);
      }
      if (what === "export") return json(exportView(ledger, name, url.searchParams.get("format") ?? "json", await batchStagesOf(ledger, name)));
      if (what === "events") return sse(ledger, name, Number(url.searchParams.get("after") ?? 0), req.signal);
    }
    if (req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { op?: string; note?: string; expected_rev?: number; wait_ms?: number };
      if (what === "jobs" && id && sub === "actions") {
        const r = await act(ledger, name, { job: id, op: String(body.op ?? ""), note: body.note ?? null, expected_rev: body.expected_rev ?? null, waitMs: Math.min(body.wait_ms ?? 0, 30_000) });
        return r.ok ? json(r, 202) : json({ error: r.error }, r.status);
      }
      if (what && CONTROL_OPS.includes(what as never)) {
        const r = await act(ledger, name, { op: what, note: body.note ?? null, waitMs: Math.min(body.wait_ms ?? 0, 30_000) });
        return r.ok ? json(r, 202) : json({ error: r.error }, r.status);
      }
    }
    return json({ error: "not found" }, 404);
  };
}

function sse(ledger: FleetLedger, name: string, after: number, signal: AbortSignal): Response {
  let last = after;
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctl) {
      while (!signal.aborted) {
        const rows = ledger.db
          .query("SELECT * FROM fleet_events WHERE pipeline = ? AND id > ? ORDER BY id LIMIT 200")
          .all(name, last) as Array<{ id: number; job_id: string | null; ts: number; kind: string; data_json: string }>;
        for (const e of rows) {
          last = e.id;
          ctl.enqueue(enc.encode(`id: ${e.id}\nevent: ${e.kind}\ndata: ${JSON.stringify({ job: e.job_id, ts: e.ts, data: JSON.parse(e.data_json) })}\n\n`));
        }
        await Bun.sleep(1000);
      }
      ctl.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

export function serveHttp(ledger: FleetLedger, port: number) {
  return Bun.serve({ hostname: "127.0.0.1", port, fetch: fleetFetch(ledger), idleTimeout: 0 });
}

// ------------------------------------------------------------------- MCP

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<string>;
}

const str = (d: string) => ({ type: "string", description: d });

export function mcpTools(ledger: FleetLedger): Tool[] {
  const need = (a: Record<string, unknown>, k: string): string => {
    const v = a[k];
    if (typeof v !== "string" || !v) throw new Error(`${k} is required`);
    return v;
  };
  return [
    {
      name: "fleet_list",
      description: "List known fleets (pipelines) with daemon pid and seats.",
      inputSchema: { type: "object", properties: {} },
      run: async () => JSON.stringify(ledger.daemons().map((d) => ({ name: d.pipeline, pid: d.pid, rev: d.pipeline_rev, seats: d.seats }))),
    },
    {
      name: "fleet_status",
      description: "Status snapshot of a fleet: seats, job counts by stage/status, open batch, holds (oldest first, with rev for fleet_act).",
      inputSchema: { type: "object", properties: { name: str("fleet / pipeline name") }, required: ["name"] },
      run: async (a) => {
        const s = snapshot(ledger, need(a, "name"));
        return s ? formatSnapshot(s, formatAge) : `no fleet ${a.name}`;
      },
    },
    {
      name: "fleet_holds",
      description: "Held jobs with their full hold reason (worker's own words for blocked; QA report for product_fail).",
      inputSchema: { type: "object", properties: { name: str("fleet name") }, required: ["name"] },
      run: async (a) => JSON.stringify(snapshot(ledger, need(a, "name"))?.holds ?? [], null, 1),
    },
    {
      name: "fleet_job",
      description: "One job: ledger row (status, stage, rev, hold), stage runs with gate output, and its recent events.",
      inputSchema: { type: "object", properties: { name: str("fleet name"), job: str("job id") }, required: ["name", "job"] },
      run: async (a) => JSON.stringify(jobDetail(ledger, need(a, "name"), need(a, "job")) ?? { error: "no such job" }, null, 1),
    },
    {
      name: "fleet_act",
      description:
        `Root action on a job: ${JOB_OPS.join(" | ")}. resume = continue the held stage (note is sent to the worker); retry = fresh worker; ` +
        "skip/accept = advance past the stage; reject = cancel its worker if one is running, then fail the job. Pass expected_rev from fleet_job/fleet_holds; waits up to 15 s for the daemon to apply it.",
      inputSchema: {
        type: "object",
        properties: { name: str("fleet name"), job: str("job id"), op: { type: "string", enum: [...JOB_OPS] }, note: str("message for the worker / audit"), expected_rev: { type: "number" } },
        required: ["name", "job", "op"],
      },
      run: async (a) => {
        const r = await act(ledger, need(a, "name"), { job: need(a, "job"), op: need(a, "op"), note: (a.note as string) ?? null, expected_rev: typeof a.expected_rev === "number" ? a.expected_rev : null, waitMs: 15_000 });
        return r.ok ? `action ${r.action_id}: ${r.result ?? "queued (daemon not running or busy — applied on its next tick)"}` : `error ${r.status}: ${r.error}`;
      },
    },
    {
      name: "fleet_control",
      description: `Fleet-wide control: ${CONTROL_OPS.join(" | ")}.`,
      inputSchema: { type: "object", properties: { name: str("fleet name"), op: { type: "string", enum: [...CONTROL_OPS] }, note: str("reason") }, required: ["name", "op"] },
      run: async (a) => {
        const r = await act(ledger, need(a, "name"), { op: need(a, "op"), note: (a.note as string) ?? null, waitMs: 15_000 });
        return r.ok ? `action ${r.action_id}: ${r.result ?? "queued"}` : `error ${r.status}: ${r.error}`;
      },
    },
    {
      name: "fleet_report",
      description: "Where the time went: daemon down / paused / batch freeze, seat time by implementation / QA / integrator / wasted / idle, utilization without the wasted part, done per hour and per seat-hour, holds, per-stage durations.",
      inputSchema: { type: "object", properties: { name: str("fleet name"), since: str("window, e.g. 6h / 24h / 7d (default 24h)") }, required: ["name"] },
      run: async (a) => {
        const r = buildReport(ledger, need(a, "name"), parseSince((a.since as string) ?? "24h"));
        return r ? formatReport(r) : "no events yet";
      },
    },
  ];
}

/** Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0): initialize, tools/list, tools/call. */
export async function serveMcp(ledger: FleetLedger, input: NodeJS.ReadableStream = process.stdin, write: (s: string) => void = (s) => process.stdout.write(s)): Promise<void> {
  const tools = mcpTools(ledger);
  const send = (msg: unknown) => write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const { id, method, params } = msg;
    if (id === undefined) continue; // notification
    try {
      if (method === "initialize") {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: (params?.protocolVersion as string) ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "openseek-fleet", version: "1" } } });
      } else if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: tools.map(({ run: _r, ...t }) => t) } });
      } else if (method === "tools/call") {
        const tool = tools.find((t) => t.name === params?.name);
        if (!tool) {
          send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${String(params?.name)}` } });
          continue;
        }
        try {
          const text = await tool.run((params?.arguments as Record<string, unknown>) ?? {});
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (e) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true } });
        }
      } else {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
      }
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
    }
  }
}
