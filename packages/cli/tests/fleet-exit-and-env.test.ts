// Leaving a daemon, and what a pinned worker passes on: checked through the real CLI where the bug lived in the wiring.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaveDaemon } from "../src/fleet-cli.ts";

describe("leaveDaemon", () => {
  test("stop --now leaves in the same tick, before anything can yield to a killed gate's callback", () => {
    const calls: string[] = [];
    void leaveDaemon(true, { flush: async () => void calls.push("flush") }, (code) => calls.push(`exit ${code}`));
    expect(calls).toEqual(["exit 0"]);
  });

  test("any other way out waits for the verdicts, and does not exit", async () => {
    const calls: string[] = [];
    await leaveDaemon(
      false,
      {
        flush: async () => {
          await Bun.sleep(5);
          calls.push("flushed");
        },
      },
      (code) => calls.push(`exit ${code}`),
    );
    expect(calls).toEqual(["flushed"]);
  });
});

describe("a pinned worker through the CLI", () => {
  test("its requests carry the id, its tool's child process does not inherit it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pinned-"));
    const seen: Array<string | null> = [];
    let turn = 0;
    const toolCall = (name: string, args: unknown) => {
      const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return `${chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
    };
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/models")) return Response.json({ data: [{ id: "fake", max_model_len: 100000 }] });
        if (path.startsWith("/_osp/")) return new Response("{}", { status: 202 });
        seen.push(req.headers.get("x-osp-execution-id"));
        turn += 1;
        const body = turn === 1 ? toolCall("bash", { command: 'echo "[$OSP_EXECUTION_ID]" > child-env.txt' }) : toolCall("submit_result", { status: "done", summary: "ok" });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      const cli = join(import.meta.dir, "..", "src", "index.ts");
      const proc = Bun.spawn(["bun", cli, "agent", "run", "go", "--wait", "--json", "--cwd", dir, "--model", "fake", "--sandbox", "off"], {
        cwd: join(import.meta.dir, "..", "..", ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          OPENSEEK_AGENT_DB: join(dir, "agent.sqlite"),
          OPENSEEK_PROVIDER: "vllm",
          OPENSEEK_MODEL: "fake",
          OPENSEEK_BASE_URL: `http://127.0.0.1:${server.port}/c/ab/v1`,
          OSP_EXECUTION_ID: "ab:c1:a:t1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(new Set(seen)).toEqual(new Set(["ab:c1:a:t1"]));
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(readFileSync(join(dir, "child-env.txt"), "utf8").trim()).toBe("[]");
    } finally {
      server.stop(true);
    }
  }, 30_000);
});
