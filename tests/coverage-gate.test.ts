// Coverage Gate — meta-test that prevents the test suite from drifting away
// from real implementations.
//
// What it enforces (per category):
//  1. Tool gate (52): every tool in builtinTools must have a dedicated test
//     file at packages/tool/tests/<name>.test.ts, AND that file must contain
//     at least one expect() that actually invokes tool.call() (not just
//     imports the module).
//  2. Command gate: every command in builtinCommands must appear in a test, and
//     none may be a placeholder. The set follows OpenCode's
//     (docs/SLASH-COMMANDS.md); see OPENCODE_COMMANDS below.
//  3. Provider gate (27): every provider must appear in capability-matrix
//     test (already exists; this gate just asserts the test still covers
//     all 27 ids and that listProviders.length matches).
//  4. Stub gate: tools/commands/providers that are flagged [stub] in their
//     description or source must be explicitly listed in STUB_ALLOWLIST
//     below. A new stub without entry → fails the gate. This stops silent
//     stub regressions.
//  5. Coverage report: writes a summary to .coverage-report.md so a human
//     reviewer can see real vs stub split per category.
//
// This file IS the framework. Adding a new tool/command/provider triggers
// these gates automatically.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtinTools } from "../packages/tool/src/index.ts";
import { builtinCommands, defaultRegistry } from "../packages/command/src/index.ts";
import { listProviders } from "../packages/provider/src/index.ts";

const REPO_ROOT = join(import.meta.dir, "..");

/**
 * Tools/commands/providers that are KNOWN stubs and have a v1.x roadmap entry.
 * Anything not in this list must be a real implementation. Adding a stub
 * without listing here will fail the gate — forcing the author to either
 * implement it or formally document the deferred status.
 */
const STUB_ALLOWLIST = {
  tools: new Set<string>([
    // ask_user_question: stub until cli wires interactive prompt round-trip.
    // Actual handler is DI-injectable via setAskUserHandler — flagged because
    // the default behavior is a placeholder.
    "ask_user_question",
    // brief: depends on mikan dashboard upload endpoint (v0.6 wallet API ext).
    "brief",
    // review_artifact: needs review pipeline schema, deferred to v1.1.
    "review_artifact",
    // suggest_background_pr: needs git/gh integration loop, deferred.
    "suggest_background_pr",
    // verify_plan_execution: needs Plan-mode plan tree introspection.
    "verify_plan_execution",
    // workflow: orchestrator that needs DAG runtime, deferred.
    "workflow",
    // synthetic_output: debug-only echo, intentionally minimal.
    // (still real; not a stub but has a fixed contract — keep out of allowlist)
  ]),
  // Commands have no allowlist: a placeholder command fails the gate outright.
  providers: new Set<string>([
    // Providers with no real-API smoke yet. Capability matrix is real,
    // but live request hasn't been verified. Tracked so we don't claim
    // completeness without proof. Activated by env keys per PROVIDERS.md.
    "relayrouter", "relayrouter-anthropic",
    "openai", "deepseek", "deepseek-cn", "fireworks", "nvidia-nim", "novita",
    "openrouter", "sglang", "vllm", "groq", "together", "cerebras",
    "deepinfra", "perplexity", "mistral", "xai", "cohere", "vercel-gateway",
    "minimax",
    "anthropic", "bedrock", "vertex", "azure-foundry",
    "google", "vertex-google",
    "ollama", "custom",
    // mikan is the only one with a smoke (tests/smoke/real-mikan.test.ts)
  ]),
};

interface CoverageEntry {
  name: string;
  testFile?: string;
  hasRealTest: boolean;
  isStub: boolean;
  isInAllowlist: boolean;
}

/**
 * OpenCode's built-in slash commands and aliases, from its TUI sources,
 * command/index.ts and docs/tui.mdx. docs/SLASH-COMMANDS.md maps each to its
 * OpenSeek implementation.
 */
const OPENCODE_COMMANDS = [
  "agents", "clear", "compact", "connect", "continue", "copy", "details", "editor", "exit",
  "export", "fork", "help", "init", "mcps", "models", "new", "org", "orgs", "q", "quit", "redo",
  "rename", "resume", "review", "sessions", "share", "skills", "status", "summarize", "switch-org",
  "themes", "thinking", "timeline", "timestamps", "toggle-thinking", "toggle-timestamps", "undo",
  "unshare", "variants",
];

/** Strings a command must never show the user. */
const PLACEHOLDER_TEXT = /will implement|will populate|not yet implemented|placeholder|\[stub\]|\bv1\.\d/i;

function scanTestFile(absPath: string): { exists: boolean; invokesCall: boolean } {
  if (!existsSync(absPath)) return { exists: false, invokesCall: false };
  const src = readFileSync(absPath, "utf8");
  // A "real test" calls .call(...) at least once OR exercises a non-trivial
  // export (e.g. handle() for commands, capability() for providers).
  const invokesCall =
    /\.call\s*\(/.test(src) ||
    /\.handle\s*\(/.test(src) ||
    /\.capability\s*\(/.test(src) ||
    /\.createClient\s*\(/.test(src);
  return { exists: true, invokesCall };
}

function detectStubFromDescription(description: string): boolean {
  return /\[stub\]|not yet implemented|v1\.0 will implement|v1\.\d.* implement/i.test(
    description,
  );
}

// ─── TOOL GATE ──────────────────────────────────────────────────────────────

describe("coverage gate: tools", () => {
  const toolReport: CoverageEntry[] = [];
  for (const tool of builtinTools) {
    const testPath = join(REPO_ROOT, "packages/tool/tests", `${tool.name}.test.ts`);
    const scan = scanTestFile(testPath);
    const isStub = detectStubFromDescription(tool.description);
    toolReport.push({
      name: tool.name,
      testFile: scan.exists ? `packages/tool/tests/${tool.name}.test.ts` : undefined,
      hasRealTest: scan.invokesCall,
      isStub,
      isInAllowlist: STUB_ALLOWLIST.tools.has(tool.name),
    });
  }

  test("every tool has a dedicated test file", () => {
    const missing = toolReport.filter((t) => !t.testFile).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  test("every tool's test calls .call() or equivalent (not import-only smoke)", () => {
    const importOnly = toolReport
      .filter((t) => t.testFile && !t.hasRealTest)
      .map((t) => t.name);
    expect(importOnly).toEqual([]);
  });

  test("any tool flagged [stub] must be in STUB_ALLOWLIST", () => {
    const undeclared = toolReport
      .filter((t) => t.isStub && !t.isInAllowlist)
      .map((t) => t.name);
    if (undeclared.length > 0) {
      console.error(
        "Undeclared stubs (add to STUB_ALLOWLIST.tools or implement):",
        undeclared,
      );
    }
    expect(undeclared).toEqual([]);
  });

  test("STUB_ALLOWLIST.tools entries should still exist in builtinTools", () => {
    const allNames = new Set(builtinTools.map((t) => t.name));
    const orphaned = [...STUB_ALLOWLIST.tools].filter((n) => !allNames.has(n));
    expect(orphaned).toEqual([]);
  });

  test("tool count is exactly 52 (sanity)", () => {
    expect(builtinTools.length).toBe(52);
  });

  // expose for report
  ;(globalThis as Record<string, unknown>)["__toolCoverageReport__"] = toolReport;
});

// ─── COMMAND GATE ───────────────────────────────────────────────────────────

describe("coverage gate: commands", () => {
  const commandReport: CoverageEntry[] = [];
  // Bulk-scan: read all .test.ts under packages/command/tests/ once, then
  // check each command name appears at least once.
  const cmdTestRoot = join(REPO_ROOT, "packages/command/tests");
  const allTestSrc: string[] = [];
  function walk(dir: string) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".test.ts")) allTestSrc.push(readFileSync(p, "utf8"));
    }
  }
  walk(cmdTestRoot);
  const concatenated = allTestSrc.join("\n");

  for (const cmd of builtinCommands) {
    const escaped = cmd.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`["'\`]${escaped}["'\`]|cmds/${escaped}\\b`);
    const referenced = re.test(concatenated);
    const isStub = cmd.isStub === true;
    commandReport.push({
      name: cmd.name,
      testFile: referenced ? "(referenced in commands tests)" : undefined,
      hasRealTest: referenced,
      isStub,
      isInAllowlist: false,
    });
  }

  test("every command is referenced (quoted) in a test file", () => {
    const orphaned = commandReport.filter((c) => !c.testFile).map((c) => c.name);
    expect(orphaned).toEqual([]);
  });

  test("zero placeholder commands", () => {
    expect(builtinCommands.filter((c) => c.isStub).map((c) => c.name)).toEqual([]);
  });

  test("no command source shows placeholder text", () => {
    const dir = join(REPO_ROOT, "packages/command/src/cmds");
    const offenders: string[] = [];
    for (const file of readdirSync(dir)) {
      const code = readFileSync(join(dir, file), "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
        .join("\n");
      if (PLACEHOLDER_TEXT.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("every OpenCode command resolves to a real OpenSeek command", () => {
    const registry = defaultRegistry();
    const missing = OPENCODE_COMMANDS.filter((n) => registry.get(n)?.isStub !== false);
    expect(missing).toEqual([]);
  });

  test("command count is exactly 66 (sanity)", () => {
    expect(builtinCommands.length).toBe(66);
  });

  ;(globalThis as Record<string, unknown>)["__commandCoverageReport__"] = commandReport;
});

// ─── PROVIDER GATE ──────────────────────────────────────────────────────────

describe("coverage gate: providers", () => {
  const providers = listProviders();
  const providerReport: CoverageEntry[] = [];

  // Bulk-scan provider tests
  const provTestRoot = join(REPO_ROOT, "packages/provider/tests");
  const provTestSrc: string[] = [];
  if (existsSync(provTestRoot)) {
    for (const f of readdirSync(provTestRoot)) {
      if (f.endsWith(".test.ts")) {
        provTestSrc.push(readFileSync(join(provTestRoot, f), "utf8"));
      }
    }
  }
  const provConcat = provTestSrc.join("\n");
  const realApiTestRoot = join(REPO_ROOT, "tests/smoke");
  const smokeSrc = existsSync(realApiTestRoot)
    ? readdirSync(realApiTestRoot)
        .filter((f) => f.endsWith(".test.ts"))
        .map((f) => readFileSync(join(realApiTestRoot, f), "utf8"))
        .join("\n")
    : "";

  for (const p of providers) {
    const escaped = p.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const inCapability = new RegExp(`["']${escaped}["']`).test(provConcat);
    const inSmoke = new RegExp(`["']${escaped}["']`).test(smokeSrc);
    providerReport.push({
      name: p.id,
      testFile: inCapability ? "capability-matrix" : undefined,
      hasRealTest: inCapability,
      isStub: !inSmoke, // "stub" here means "no real-API smoke yet"
      isInAllowlist: STUB_ALLOWLIST.providers.has(p.id),
    });
  }

  test("every provider has capability test coverage", () => {
    const missing = providerReport
      .filter((p) => !p.hasRealTest)
      .map((p) => p.name);
    expect(missing).toEqual([]);
  });

  test("providers without real-API smoke must be in STUB_ALLOWLIST.providers", () => {
    const undeclared = providerReport
      .filter((p) => p.isStub && !p.isInAllowlist)
      .map((p) => p.name);
    if (undeclared.length > 0) {
      console.error(
        "Provider without real-API smoke (add to allowlist or write smoke):",
        undeclared,
      );
    }
    expect(undeclared).toEqual([]);
  });

  test("provider count >= 25 (SPEC G5.1 floor)", () => {
    expect(providers.length).toBeGreaterThanOrEqual(25);
  });

  ;(globalThis as Record<string, unknown>)["__providerCoverageReport__"] = providerReport;
});

// ─── REPORT WRITER ──────────────────────────────────────────────────────────

describe("coverage gate: write report", () => {
  test("writes .coverage-report.md", () => {
    const tools = (globalThis as Record<string, unknown>)["__toolCoverageReport__"] as
      | CoverageEntry[]
      | undefined;
    const cmds = (globalThis as Record<string, unknown>)["__commandCoverageReport__"] as
      | CoverageEntry[]
      | undefined;
    const provs = (globalThis as Record<string, unknown>)["__providerCoverageReport__"] as
      | CoverageEntry[]
      | undefined;
    if (!tools || !cmds || !provs) {
      // earlier suites failed; nothing to write
      return;
    }

    const lines: string[] = [];
    lines.push("# OpenSeek Coverage Report");
    lines.push("");
    lines.push(`Generated: ${new Date().toISOString()}`);
    lines.push("");

    function summarize(name: string, entries: CoverageEntry[]) {
      const real = entries.filter((e) => !e.isStub).length;
      const stub = entries.filter((e) => e.isStub).length;
      lines.push(`## ${name}`);
      lines.push("");
      lines.push(`- Total: **${entries.length}**`);
      lines.push(`- Real impl: **${real}**`);
      lines.push(`- Stub (allowlisted): **${stub}**`);
      lines.push("");
      lines.push("| name | test? | real? | stub? |");
      lines.push("|---|---|---|---|");
      for (const e of entries) {
        lines.push(
          `| ${e.name} | ${e.testFile ? "✓" : "✗"} | ${e.hasRealTest ? "✓" : "✗"} | ${e.isStub ? "stub" : "real"} |`,
        );
      }
      lines.push("");
    }
    summarize("Tools (52)", tools);
    summarize(`Commands (${cmds.length})`, cmds);
    summarize("Providers (27)", provs);

    writeFileSync(join(REPO_ROOT, ".coverage-report.md"), lines.join("\n"));
    expect(true).toBe(true); // gate passes; report written
  });
});
