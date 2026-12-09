import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fleetDirective,
  gitDirtyState,
  PROVIDER_LIMIT,
  parseFleetResult,
  scopeViolations,
} from "../src/agent/fleet-result.ts";

// The reply contract and write-scope checks shared by the native runners (moved from the retired T3 bridge tests).

const tmp = () => mkdtempSync(join(tmpdir(), "fleet-result-"));
const block = (o: unknown) => `Done.\n\n\`\`\`fleet-result\n${JSON.stringify(o)}\n\`\`\``;
const finding = {
  where: "a.ts:1",
  severity: "wrong",
  quote: "q",
  problem: "p",
  evidence: "e",
  suggested_fix: "s",
};

describe("fleet-result parsing", () => {
  test("takes the last block", () => {
    expect(
      parseFleetResult(
        `${block({ status: "failed", summary: "x" })}\n${block({ status: "done", summary: "y" })}`,
        false,
      ),
    ).toEqual({ result: { status: "done", summary: "y" } });
  });
  test("``` inside a JSON string does not end the block", () => {
    const r = parseFleetResult(
      block({ status: "done", summary: "fixed ```js\nx()\n``` block" }),
      false,
    );
    expect(r).toMatchObject({ result: { summary: "fixed ```js\nx()\n``` block" } });
  });
  test("an unclosed last block never falls back to an earlier one", () => {
    const text = `${block({ status: "done", summary: "template" })}\n\`\`\`fleet-result\n{"status":"failed","summary":"real"`;
    expect("error" in parseFleetResult(text, false)).toBe(true);
  });
  test("rejects missing, invalid and finding-less review results; names the bad finding field", () => {
    expect("error" in parseFleetResult("no block", false)).toBe(true);
    expect("error" in parseFleetResult(block({ status: "maybe", summary: "x" }), false)).toBe(true);
    expect("error" in parseFleetResult(block({ status: "done", summary: "x" }), true)).toBe(true);
    const bad = parseFleetResult(
      block({ status: "done", summary: "x", findings: [{ ...finding, quote: "" }] }),
      true,
    );
    expect("error" in bad && bad.error).toContain("findings");
    expect(
      parseFleetResult(block({ status: "done", summary: "x", findings: [finding] }), true),
    ).toMatchObject({ result: { findings: [finding] } });
  });
  test("directive: findings only for reviews, read-only and no-delete wording, non-empty finding template", () => {
    expect(fleetDirective({ findings: true })).toContain('"quote":"exact text"');
    expect(fleetDirective({})).not.toContain("findings");
    expect(fleetDirective({ writePaths: [] })).toContain("READ-ONLY");
    expect(fleetDirective({ writePaths: ["src/**"] })).toContain("Write scope: change only src/**");
    expect(fleetDirective({ noDelete: true })).toContain("Do not delete");
  });
});

describe("write scope (same semantics as OpenSeek writePaths)", () => {
  const cwd = "/repo";
  test("plain directories, trailing slash, globs, absolute paths inside cwd", () => {
    expect(scopeViolations(["reports/job-1/a.md"], cwd, ["reports/job-1"])).toEqual([]);
    expect(scopeViolations(["reports/job-1/a.md"], cwd, ["reports/job-1/"])).toEqual([]);
    expect(scopeViolations(["/repo/src/tools/x/a.ts"], cwd, ["src/tools/x/**"])).toEqual([]);
    expect(scopeViolations(["package.json"], cwd, ["src/tools/x/**"])).toEqual(["package.json"]);
  });
  test("escaping cwd is always a violation; read-only flags any file", () => {
    expect(
      scopeViolations(["src/tools/x/../../../package.json"], cwd, ["src/tools/x/**"]),
    ).toHaveLength(1);
    expect(scopeViolations(["../other/a"], cwd, undefined)).toHaveLength(1);
    expect(scopeViolations(["../../etc/passwd", "/etc/hosts"], cwd, ["**"])).toHaveLength(2); // globs never cover paths outside cwd
    expect(scopeViolations(["notes.md"], cwd, [])).toEqual(["notes.md"]);
    expect(scopeViolations(["notes.md"], cwd, undefined)).toEqual([]);
  });
});

describe("git change detection", () => {
  test("gitDirtyState fingerprints dirty and untracked files and sees edits", async () => {
    const dir = tmp();
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, ...a]);
    git("init", "-q");
    await Bun.write(join(dir, "a.txt"), "one");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    expect(gitDirtyState(dir)?.size).toBe(0);
    await Bun.write(join(dir, "a.txt"), "two");
    await Bun.write(join(dir, "new file.md"), "x");
    const s1 = gitDirtyState(dir);
    expect([...(s1?.keys() ?? [])].sort()).toEqual(["a.txt", "new file.md"]);
    await Bun.write(join(dir, "a.txt"), "three");
    expect(gitDirtyState(dir)?.get("a.txt")).not.toBe(s1?.get("a.txt"));
    expect(gitDirtyState(tmp())).toBeNull();
  });
});

describe("capacity errors vs task errors", () => {
  test("only real capacity messages become rate_limit", async () => {
    for (const e of [
      "You've hit your usage limit. Try again at 5pm.",
      "rate_limit_error: This request would exceed the rate limit",
      "429 Too Many Requests",
      'API Error: 529 {"type":"overloaded_error"}',
      "stream error: status code: 503 Service Unavailable",
      "You exceeded your current quota",
      'API Error: 500 {"type":"api_error"}',
      "API Error: Connection error.",
      "API Error: Request timed out.",
      "5-hour limit reached ∙ resets 3pm",
      "Weekly limit reached · resets Mon",
      "stream disconnected before completion: error sending request",
    ])
      expect(PROVIDER_LIMIT.test(e)).toBe(true);
    for (const e of [
      "Claude Code process exited with code 1 (src/app.ts:512)",
      "the connection to the test db refused: ECONNREFUSED 127.0.0.1:5432",
      "TypeError in src/credit-card.ts",
      "network.test.ts failed",
      "capacity planner returned 500 rows",
    ])
      expect(PROVIDER_LIMIT.test(e)).toBe(false);
  });
});
