import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentSessionHandlers, importedThreadId } from "../../src/orch2/agentSessionHandlers.ts";
import { parseTranscript, scanAgentSessions } from "../../src/orch2/agentSessions.ts";
import { OrchStore, type ProjectDoc } from "../../src/orch2/store.ts";

const root = mkdtempSync(join(tmpdir(), "agent-sessions-"));
const homes = { claude: join(root, "claude"), codex: join(root, "codex") };
const workspace = join(root, "work", "demo");
const elsewhere = join(root, "work", "other");
mkdirSync(workspace, { recursive: true });
mkdirSync(elsewhere, { recursive: true });
const lines = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
const recent = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();

const claudeSession = "0b7c9a3e-1111-4222-8333-444455556666";
const claudeFile = join(homes.claude, "projects", "-work-demo", `${claudeSession}.jsonl`);
mkdirSync(join(homes.claude, "projects", "-work-demo"), { recursive: true });
writeFileSync(
  claudeFile,
  lines([
    { type: "user", cwd: workspace, sessionId: claudeSession, timestamp: recent, isMeta: true, message: { role: "user", content: "<local-command-caveat>x</local-command-caveat>" } },
    { type: "user", cwd: workspace, sessionId: claudeSession, timestamp: recent, message: { role: "user", content: "Fix the flaky login test\nmore detail" } },
    { type: "assistant", cwd: workspace, sessionId: claudeSession, timestamp: recent, message: { role: "assistant", model: "claude-haiku-5-5", content: [{ type: "tool_use", id: "t1" }, { type: "text", text: "Fixed it." }] } },
    { type: "user", cwd: workspace, sessionId: claudeSession, timestamp: recent, message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
    { type: "user", cwd: workspace, sessionId: claudeSession, timestamp: recent, isSidechain: true, message: { role: "user", content: "subagent prompt" } },
  ]),
);

const codexId = "019a5f00-0000-7000-8000-00000000000c";
const codexDir = join(homes.codex, "sessions", "2026", "12", "06");
mkdirSync(codexDir, { recursive: true });
writeFileSync(
  join(codexDir, `rollout-2026-12-06T10-00-00-${codexId}.jsonl`),
  lines([
    { type: "session_meta", timestamp: recent, payload: { id: codexId, cwd: workspace } },
    { type: "turn_context", payload: { model: "gpt-6-astra" } },
    { type: "response_item", timestamp: recent, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
    { type: "event_msg", timestamp: recent, payload: { type: "user_message", message: "Add a dark mode toggle" } },
    { type: "response_item", timestamp: recent, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added." }] } },
  ]),
);
// An old session elsewhere: listed by the scan, too old to import.
const oldFile = join(homes.claude, "projects", "-work-other", "old.jsonl");
mkdirSync(join(homes.claude, "projects", "-work-other"), { recursive: true });
writeFileSync(oldFile, lines([{ type: "user", cwd: elsewhere, sessionId: "old", message: { role: "user", content: "hi" } }]));
const longAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000);
utimesSync(oldFile, longAgo, longAgo);

describe("agent session scan and import", () => {
  test("scan groups sessions by directory, newest first", async () => {
    const projects = await scanAgentSessions(homes);
    expect(projects.map((p) => [p.path, p.sources.sort(), p.threadCount])).toEqual([
      [workspace, ["claudeAgent", "codex"], 2],
      [elsewhere, ["claudeAgent"], 1],
    ]);
  });

  test("parsing keeps what the user typed and the replies", async () => {
    const [project] = await scanAgentSessions(homes);
    const claude = project!.transcripts.find((file) => file.source === "claudeAgent")!;
    const thread = parseTranscript(claude, await Bun.file(claude.filePath).text())!;
    expect(thread.sessionId).toBe(claudeSession);
    expect(thread.title).toBe("Fix the flaky login test");
    expect(thread.model).toBe("claude-haiku-5-5");
    expect(thread.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Fix the flaky login test\nmore detail"],
      ["assistant", "Fixed it."],
    ]);
  });

  test("import makes resumable threads once; the project must still match", async () => {
    const store = new OrchStore();
    store.projects.set("p1", { id: "p1", title: "demo", workspaceRoot: workspace, deletedAt: null } as unknown as ProjectDoc);
    const handlers = agentSessionHandlers(store, () => homes) as Record<string, (input: unknown) => Promise<any>>;
    const scan = await handlers["agentSessions.scan"]!({});
    expect(scan.candidates[0]).toMatchObject({ path: workspace, projectId: "p1", alreadyImported: false });
    expect(scan.candidates[1]).toMatchObject({ path: elsewhere, title: "other", alreadyImported: false });

    expect(await handlers["agentSessions.import"]!({ projectId: "p1" })).toEqual({ importedCount: 2, skippedCount: 0 });
    const codexThread = store.threads.get(importedThreadId({ source: "codex", sessionId: codexId }))!;
    expect(codexThread.title).toBe("Add a dark mode toggle");
    expect(codexThread.wire).toEqual({ native: { provider: "codex", session: codexId } });
    expect(codexThread.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6-astra" });
    expect(codexThread.items.map((item) => item.type)).toEqual(["user_message", "assistant_message"]);
    expect(codexThread.runs).toHaveLength(1);

    expect(await handlers["agentSessions.import"]!({ projectId: "p1" })).toEqual({ importedCount: 0, skippedCount: 2 });
    expect((await handlers["agentSessions.scan"]!({})).candidates[0].alreadyImported).toBe(true);
    await expect(handlers["agentSessions.import"]!({ projectId: "p1", expectedWorkspaceRoot: elsewhere })).rejects.toMatchObject({
      _tag: "AgentSessionImportProjectChangedError",
    });
    await expect(handlers["agentSessions.import"]!({ projectId: "nope" })).rejects.toMatchObject({
      _tag: "AgentSessionImportProjectNotFoundError",
    });
  });
});
