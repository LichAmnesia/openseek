import { z } from "zod";
import { type BoundedResult, PIPES_HELD_NOTE, runBounded } from "../run-bounded.ts";
import type { Tool, ToolResult } from "../types.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

const inputSchema = z.object({
  command: z.string().min(1).describe("Shell command to execute via /bin/sh -c."),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Hard timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`),
});

type BashInput = z.infer<typeof inputSchema>;

const bash: Tool<typeof inputSchema> = {
  name: "bash",
  description:
    "Execute a shell command via /bin/sh -c with a default 60s timeout. Captures stdout, stderr, and exit code.",
  inputSchema,
  permission: "deny-in-plan",
  async call(input: BashInput, ctx): Promise<ToolResult> {
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let r: BoundedResult;
    try {
      r = await runBounded(["/bin/sh", "-c", input.command], { cwd: ctx.cwd, abort: ctx.abort, timeoutMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "error", message: `failed to spawn shell: ${msg}` };
    }
    const stdoutBlock = r.stdout.length > 0 ? `\n## stdout\n${r.stdout}` : "";
    const stderrBlock = r.stderr.length > 0 ? `\n## stderr\n${r.stderr}` : "";
    const note = r.pipesHeld ? PIPES_HELD_NOTE : "";
    if (r.timedOut || r.aborted) {
      const what = r.timedOut ? `command timed out after ${timeoutMs}ms` : "command cancelled";
      return { kind: "error", message: `${what}; its process group was killed.${stdoutBlock}${stderrBlock}${note}` };
    }
    return { kind: "text", text: `# exit ${r.exitCode ?? "?"}${stdoutBlock}${stderrBlock}${note}` };
  },
};

export default bash;
