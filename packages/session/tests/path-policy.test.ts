import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AnyTool } from "@openseek/tool";
import { bashPathTargets, createPathPolicy, runSession } from "../src/index.ts";
import { createMockModel, toolCallChunks, textChunks } from "../src/mock-provider.ts";

const ROOT = "/Users/dev/ws/acmebot.ai";
const req = (name: string, input: unknown) => ({ id: "t1", name, input, cwd: ROOT, mode: "yolo" as const });

describe("PathPolicy", () => {
  const policy = createPathPolicy(ROOT);

  test("relative and in-root paths are allowed", () => {
    expect(policy(req("read", { path: "src/a.ts" })).allow).toBe(true);
    expect(policy(req("write", { path: `${ROOT}/x/y.ts` })).allow).toBe(true);
    expect(policy(req("read", { path: "/tmp/scratch.txt" })).allow).toBe(true);
  });

  test("out-of-root read is denied with roots listed", () => {
    const d = policy(req("read", { path: "/etc/passwd" }));
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.message).toContain("Allowed roots:");
  });

  test("near-miss root gets a did-you-mean hint, never a rewrite", () => {
    const d = policy(req("write", { path: "/Users/dev/ws/acme.ai/tools/x.ts" }));
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.message).toContain(`Did you mean ${ROOT}?`);
  });

  test("writes outside writeRoots denied even if readable", () => {
    const p = createPathPolicy(ROOT, { readRoots: ["/Users/dev/ws/ref"] });
    expect(p(req("read", { path: "/Users/dev/ws/ref/a.md" })).allow).toBe(true);
    expect(p(req("edit", { path: "/Users/dev/ws/ref/a.md" })).allow).toBe(false);
  });

  test("bash cd and redirection targets are checked", () => {
    expect(policy(req("bash", { command: "cd /Users/dev/ws/acmx && ls" })).allow).toBe(false);
    expect(policy(req("bash", { command: "echo hi > /etc/x" })).allow).toBe(false);
    expect(policy(req("bash", { command: "ls 2>/dev/null && echo ok > out.txt" })).allow).toBe(true);
    expect(policy(req("bash", { command: "cd src && bun test" })).allow).toBe(true);
  });

  test("bashPathTargets parses cd + redirects", () => {
    const t = bashPathTargets('cd "/a b" && echo x >> /c/d.log; cmd 2>&1 | tee y');
    expect(t.reads).toEqual(["/a b"]);
    expect(t.writes).toEqual(["/c/d.log", "y"]);
  });

  test("onDeny fires", () => {
    const seen: string[] = [];
    const p = createPathPolicy(ROOT, { onDeny: (_r, m) => seen.push(m) });
    p(req("read", { path: "/etc/hosts" }));
    expect(seen.length).toBe(1);
  });
});

describe("toolPolicy in runSession", () => {
  test("deny runs in YOLO mode and skips the side effect", async () => {
    let executed = 0;
    const readTool: AnyTool = {
      name: "read",
      description: "read",
      inputSchema: z.object({ path: z.string() }),
      permission: "auto",
      async call() {
        executed += 1;
        return { kind: "text", text: "secret" };
      },
    } as AnyTool;
    const handle = createMockModel({
      phases: [
        { chunks: toolCallChunks("read", { path: "/etc/passwd" }, "c1") },
        { chunks: textChunks("done") },
      ],
    });
    const results: unknown[] = [];
    for await (const ev of runSession(
      { messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], mode: "yolo", reasoningEffort: "off", model: "m", provider: "mock" },
      {
        provider: { id: "mock", protocol: "openai-compat", defaultModel: "m", createClient: () => handle.model, capability: () => ({ contextWindow: 1024, maxOutput: 256, supportsThinking: false, supportsCacheControl: false, supportsToolUse: true, payloadMode: "chat-completions", requiresReasoningReplay: false }) },
        model: "m",
        tools: new Map([["read", readTool]]),
        capability: { contextWindow: 1024, maxOutput: 256, supportsThinking: false, supportsCacheControl: false, supportsToolUse: true, payloadMode: "chat-completions", requiresReasoningReplay: false },
        signal: new AbortController().signal,
        cwd: ROOT,
        maxSteps: 4,
        toolPolicy: createPathPolicy(ROOT),
      },
    )) {
      if (ev.type === "tool-result") results.push(ev.result.result);
    }
    expect(executed).toBe(0);
    expect(JSON.stringify(results)).toContain("path not allowed");
  });
});
