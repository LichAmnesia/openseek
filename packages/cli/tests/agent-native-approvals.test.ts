import { describe, expect, test } from "bun:test";

import { approvalAsk, claudeArgs, startApprovalServer } from "../src/agent/native/claude.ts";
import { codexApprovalPolicy } from "../src/agent/native/codex.ts";
import type { NativeApprovalRequest } from "../src/agent/native/types.ts";

const spec = { provider: "claude" as const, agent: "claude", model: null };

describe("native approvals", () => {
  test("claude asks through a PreToolUse hook only when a person answers", () => {
    const plain = claudeArgs(spec, { session: null, policy: {} }, "s");
    expect(plain.join(" ")).not.toContain("x-openseek-token");
    const args = claudeArgs(spec, { session: null, policy: {} }, "s", { url: "http://127.0.0.1:1/", token: "t", ask: "all" });
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash|Edit|MultiEdit|Write|NotebookEdit|WebFetch|mcp__.*");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("x-openseek-token");
  });

  test("the hook endpoint asks once and remembers answers for the session", async () => {
    const asked: NativeApprovalRequest[] = [];
    const answers = ["acceptForSession", "decline"] as const;
    const server = startApprovalServer({
      ask: "commands",
      request: async (req) => (asked.push(req), answers[asked.length - 1]!),
    });
    const post = (body: unknown, token = server.hook.token) =>
      fetch(server.hook.url, { method: "POST", headers: { "x-openseek-token": token }, body: JSON.stringify(body) });
    const bash = { tool_name: "Bash", tool_input: { command: "ls", description: "List files" } };
    const decision = async (r: Response) => ((await r.json()) as any).hookSpecificOutput.permissionDecision;
    expect(await decision(await post(bash))).toBe("allow");
    expect(await decision(await post(bash))).toBe("allow");
    expect(await decision(await post({ ...bash, tool_input: { command: "rm x" } }))).toBe("deny");
    expect(asked).toEqual([{ kind: "command", prompt: "ls", reason: "List files" }, { kind: "command", prompt: "rm x" }]);
    expect((await post(bash, "wrong")).status).toBe(403);
    server.stop();
  });

  test("what each tool call shows, and Codex's approval policy", () => {
    expect(approvalAsk("Write", { file_path: "a.py" })).toEqual({ kind: "file-change", prompt: "a.py" });
    expect(approvalAsk("WebFetch", { url: "https://x" })).toEqual({ kind: "permission", prompt: "Fetch https://x" });
    expect(codexApprovalPolicy({})).toBe("never");
    expect(codexApprovalPolicy({ approvals: { ask: "all", request: async () => "accept" } })).toBe("untrusted");
    expect(codexApprovalPolicy({ approvals: { ask: "commands", request: async () => "accept" } })).toBe("on-request");
  });
});

describe("ACP approvals", () => {
  test("asks for commands, and for edits only when everything needs a yes", async () => {
    const { acpApprovalAsk } = await import("../src/agent/native/acp.ts");
    const all = { approvals: { ask: "all" as const, request: async () => "accept" as const } };
    const commands = { approvals: { ask: "commands" as const, request: async () => "accept" as const } };
    expect(acpApprovalAsk({ kind: "execute", rawInput: { command: "ls" } }, all)).toEqual({ kind: "command", prompt: "ls" });
    expect(acpApprovalAsk({ kind: "edit", locations: [{ path: "a.py" }] }, all)).toEqual({ kind: "file-change", prompt: "a.py" });
    expect(acpApprovalAsk({ kind: "edit", locations: [{ path: "a.py" }] }, commands)).toBeNull();
    expect(acpApprovalAsk({ kind: "read" }, all)).toBeNull();
    expect(acpApprovalAsk({ kind: "execute" }, {})).toBeNull();
  });
});
