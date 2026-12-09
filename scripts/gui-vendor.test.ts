// scripts/gui-vendor.test.ts — unit tests for the vendor script's root package.json pin
// generation (overrides / patchedDependencies / llm-math aliases) and its parsing helpers.
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyGuiDependencyFields,
  collectDependencyGuardNames,
  generateGuiDependencyFields,
  parseBunLockResolved,
  parseWorkspaceOverrides,
  splitLockDocuments,
  stripJsonc,
} from "./gui-vendor";

const REPO = join(import.meta.dir, "..");
const UPSTREAM = join(process.env.HOME ?? "", "ws/oss/t3code");

const LOCK_FIXTURE = `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.26.0
        version: 12.26.0

---
lockfileVersion: '9.0'
packages:
  alpha@1.0.0:
    resolution: {integrity: sha512-a}
  beta@2.0.0:
    resolution: {integrity: sha512-b}
  beta-matched@7.7.7:
    resolution: {integrity: sha512-bm}
  gamma@3.0.0:
    resolution: {integrity: sha512-g}
  delta@1.0.0:
    resolution: {integrity: sha512-d1}
  delta@2.0.0:
    resolution: {integrity: sha512-d2}
  stale@2.0.0:
    resolution: {integrity: sha512-s}
  openseek-own@8.8.8:
    resolution: {integrity: sha512-oo}
  '@scope/thing@1.2.3':
    resolution: {integrity: sha512-t}
  '@types/react@19.3.0':
    resolution: {integrity: sha512-tr}
  '@cursor/sdk@1.5.5':
    resolution: {integrity: sha512-c}
  effect@4.2.0:
    resolution: {integrity: sha512-e}
  own-dep@6.0.0:
    resolution: {integrity: sha512-o}
  vitest@5.1.2:
    resolution: {integrity: sha512-v}
  'bin-darwin-arm64@4.0.0':
    resolution: {integrity: sha512-ba}
    os: [darwin]
    cpu: [arm64]
  'bin-darwin-x64@4.0.0':
    resolution: {integrity: sha512-bx}
    os: [darwin]
    cpu: [x64]
  'wasmthing@5.0.0':
    resolution: {integrity: sha512-w}
    cpu: [wasm32]
  'tarball-pkg@file:deps/x.tgz':
    resolution: {tarball: file:deps/x.tgz}
importers:
  apps/web:
    dependencies:
      alpha:
        specifier: 1.0.0
        version: 1.0.0
    devDependencies:
      beta:
        specifier: 2.0.0
        version: 2.0.0
snapshots:
  alpha@1.0.0:
    dependencies:
      '@cursor/sdk': 1.5.5
      '@scope/thing': 1.2.3
      '@types/react': 19.3.0
      effect: 4.2.0
      gamma: 3.0.0
      own-dep: 6.0.0
  beta@2.0.0:
    optionalDependencies:
      bin-darwin-arm64: 4.0.0
      bin-darwin-x64: 4.0.0
      wasmthing: 5.0.0
  gamma@3.0.0: {}
  stale@2.0.0: {}
  openseek-own@8.8.8: {}
  '@scope/thing@1.2.3': {}
  '@types/react@19.3.0': {}
  '@cursor/sdk@1.5.5': {}
  effect@4.2.0: {}
  own-dep@6.0.0: {}
  'vitest@5.1.2': {}
  'bin-darwin-arm64@4.0.0': {}
  'bin-darwin-x64@4.0.0': {}
  'wasmthing@5.0.0': {}
  'tarball-pkg@file:deps/x.tgz': {}
patchedDependencies:
  alpha@1.0.0: aaaa
  '@cursor/sdk@1.5.5': cccc
  effect@4.2.0: eeee
  unpinned@9.9.9: nnnn
  '@scope/thing@1.2.3': ssss
  micromark-extension-llm-math@3.1.0: llll
`;

const BUN_LOCK_FIXTURE = JSON.stringify({
  lockfileVersion: 1,
  packages: {
    alpha: ["alpha@1.0.0", "", {}],
    beta: ["beta@2.0.0", "", {}],
    "beta-matched": ["beta-matched@7.7.7", "", {}],
    gamma: ["gamma@3.0.0", "", {}],
    stale: ["stale@1.0.0", "", {}],
    "openseek-own": ["openseek-own@8.8.8", "", {}],
    "@scope/thing": ["@scope/thing@1.2.3", "", {}],
    "@scope/thing/nested": ["nested-thing@9.9.9", "", {}],
    "@types/react": ["@types/react@19.3.0", "", {}],
    "@cursor/sdk": ["@cursor/sdk@1.5.5", "", {}],
    effect: ["effect@4.2.0", "", {}],
    "own-dep": ["own-dep@6.0.0", "", {}],
    vitest: ["vitest@5.1.2", "", {}],
    "bin-darwin-arm64": ["bin-darwin-arm64@4.0.0", "", { os: "darwin", cpu: "arm64" }],
    "bin-darwin-x64": ["bin-darwin-x64@4.0.0", "", { os: "darwin", cpu: "x64" }],
    wasmthing: ["wasmthing@5.0.0", "", { cpu: "wasm32" }],
    "tarball-pkg": ["tarball-pkg@file:deps/x.tgz", "", {}],
  },
});

const WORKSPACE_FIXTURE = `overrides:
  remark-math>micromark-extension-math: npm:micromark-extension-llm-math@3.1.0
  micromark-extension-llm-math: 3.1.0
  unrelated: 1.2.3
`;

function generate(overrides: { platform?: string; arch?: string } = {}) {
  // platform/arch deliberately unset: the defaults must be the fixed derivation host.
  return generateGuiDependencyFields({
    lockText: LOCK_FIXTURE,
    workspaceText: WORKSPACE_FIXTURE,
    bunLockText: BUN_LOCK_FIXTURE,
    ownDependencyNames: new Set(["own-dep", "openseek-own", "vitest"]),
    vendoredDependencyNames: new Set(["own-dep"]),
    ...overrides,
  });
}

describe("splitLockDocuments", () => {
  test("splits on top-level --- separators and skips empty chunks", () => {
    const docs = splitLockDocuments(LOCK_FIXTURE);
    expect(docs).toHaveLength(2);
    expect(docs[0].lockfileVersion).toBe("9.0");
    expect(docs[1].packages["alpha@1.0.0"]).toBeDefined();
  });
});

describe("stripJsonc", () => {
  test("removes comments and trailing commas but keeps string content", () => {
    const raw = `{
  // a comment
  "url": "https://example.com//path", /* block */
  "n": [1, 2,],
}`;
    expect(JSON.parse(stripJsonc(raw))).toEqual({ url: "https://example.com//path", n: [1, 2] });
  });

  test("handles escaped quotes inside strings", () => {
    expect(JSON.parse(stripJsonc('{ "a": "he \\"l\\" // not a comment" }'))).toEqual({
      a: 'he "l" // not a comment',
    });
  });
});

describe("parseBunLockResolved", () => {
  test("maps top-level entries to their spec name/version, skipping nested variants", () => {
    const resolved = parseBunLockResolved(BUN_LOCK_FIXTURE);
    expect(resolved.get("alpha")).toBe("1.0.0");
    expect(resolved.get("@scope/thing")).toBe("1.2.3");
    // "@scope/thing/nested" is a nested peer variant of @scope/thing → skipped
    expect(resolved.get("nested-thing")).toBeUndefined();
    expect(resolved.has("nested-thing@9.9.9")).toBe(false);
  });

  test("aliases resolve to the real package name", () => {
    const resolved = parseBunLockResolved(
      JSON.stringify({ packages: { vite: ["@voidzero-dev/vite-plus-core@8.4.0", "", {}] } }),
    );
    expect(resolved.get("@voidzero-dev/vite-plus-core")).toBe("8.4.0");
    expect(resolved.has("vite")).toBe(false);
  });

  test("strips peer suffixes from specs", () => {
    const resolved = parseBunLockResolved(
      JSON.stringify({ packages: { foo: ["foo@1.0.0(bar@2.0.0)", "", {}] } }),
    );
    expect(resolved.get("foo")).toBe("1.0.0");
  });
});

describe("parseWorkspaceOverrides", () => {
  test("reads the overrides block as plain strings", () => {
    const parsed = parseWorkspaceOverrides(WORKSPACE_FIXTURE);
    expect(parsed["remark-math>micromark-extension-math"]).toBe("npm:micromark-extension-llm-math@3.1.0");
    expect(parsed["micromark-extension-llm-math"]).toBe("3.1.0");
  });
});

describe("generateGuiDependencyFields", () => {
  test("pins sorted, single-version, reachable/matched names and appends the llm-math aliases", () => {
    const { overrides } = generate();
    expect(Object.keys(overrides)).toEqual([
      "@cursor/sdk",
      "@scope/thing",
      "alpha",
      "beta",
      "beta-matched",
      "bin-darwin-arm64",
      "effect",
      "gamma",
      "own-dep",
      "vitest",
      "wasmthing",
      "micromark-extension-math",
      "micromark-extension-llm-math",
    ]);
    expect(overrides["micromark-extension-math"]).toBe("npm:micromark-extension-llm-math@3.1.0");
    expect(overrides["micromark-extension-llm-math"]).toBe("3.1.0");
    expect(overrides.alpha).toBe("1.0.0");
  });

  test("skips multi-version, tarball, foreign-platform and mismatched-bun names", () => {
    const { overrides } = generate();
    expect(overrides.delta).toBeUndefined(); // two versions upstream
    expect(overrides["tarball-pkg"]).toBeUndefined(); // file: resolution
    expect(overrides["bin-darwin-x64"]).toBeUndefined(); // not the host platform
    expect(overrides.stale).toBeUndefined(); // bun resolved 1.0.0, upstream locked 2.0.0
  });

  test("defaults to the fixed derivation host (darwin/arm64), not the machine running the script", () => {
    const { overrides } = generate();
    expect(overrides["bin-darwin-arm64"]).toBe("4.0.0");
    expect(overrides["bin-darwin-x64"]).toBeUndefined();
    expect(overrides.wasmthing).toBe("5.0.0"); // wasm32 without an os runs anywhere
    const x64 = generate({ arch: "x64" });
    expect(x64.overrides["bin-darwin-arm64"]).toBeUndefined();
    expect(x64.overrides["bin-darwin-x64"]).toBe("4.0.0");
  });

  test("warns about pins dropped because bun.lock disagrees with the upstream lockfile", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let logged = "";
    try {
      generate();
      logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    } finally {
      warn.mockRestore();
    }
    expect(logged).toContain("kept bun.lock's resolution");
    expect(logged).toContain("stale");
  });

  test("excludes openseek's own dependency names unless a vendored package depends on them", () => {
    const { overrides } = generate();
    expect(overrides["openseek-own"]).toBeUndefined(); // own package, not vendored
    expect(overrides["own-dep"]).toBe("6.0.0"); // own name, but vendored packages use it
  });

  test("applies the manual curation lists", () => {
    const { overrides } = generate();
    expect(overrides["@types/react"]).toBeUndefined(); // MANUAL_PIN_EXCLUSIONS
    expect(overrides["@cursor/sdk"]).toBe("1.5.5"); // pinned, but its patch is skipped below
    expect(overrides.effect).toBe("4.2.0");
    // MANUAL_PIN_INCLUSIONS re-pins a name the own-dependency guard would drop
    expect(overrides.vitest).toBe("5.1.2");
  });

  test("builds patchedDependencies: pinned names, minus skipped patches, alias patches last", () => {
    const { patchedDependencies } = generate();
    expect(patchedDependencies).toEqual({
      "@scope/thing@1.2.3": "packages/gui/_root/patches/@scope__thing@1.2.3.patch",
      "alpha@1.0.0": "packages/gui/_root/patches/alpha@1.0.0.patch",
      "micromark-extension-llm-math@3.1.0":
        "packages/gui/_root/patches/micromark-extension-llm-math@3.1.0.patch",
    });
    // @cursor/sdk and effect are pinned but their patches are skipped; unpinned names are dropped
    expect(patchedDependencies["@cursor/sdk@1.5.5"]).toBeUndefined();
    expect(patchedDependencies["effect@4.2.0"]).toBeUndefined();
    expect(patchedDependencies["unpinned@9.9.9"]).toBeUndefined();
  });

  test("throws when the lockfile has no apps/web document", () => {
    expect(() =>
      generateGuiDependencyFields({
        lockText: `---\nlockfileVersion: '9.0'\n`,
        workspaceText: WORKSPACE_FIXTURE,
        bunLockText: BUN_LOCK_FIXTURE,
        ownDependencyNames: new Set(),
        vendoredDependencyNames: new Set(),
      }),
    ).toThrow(/apps\/web/);
  });
});

describe("applyGuiDependencyFields", () => {
  test("writes once, is a byte-identical no-op afterwards, and escapes non-ASCII", () => {
    const dir = mkdtempSync(join(tmpdir(), "gui-vendor-test-"));
    const pkgPath = join(dir, "package.json");
    const original = {
      name: "fixture",
      description: "an — dash",
      dependencies: { zod: "^4.4.3" },
      overrides: { "old-pin": "1.0.0" },
      patchedDependencies: { "old@1.0.0": "x.patch" },
    };
    writeFileSync(pkgPath, `${JSON.stringify(original, null, 2)}\n`);
    const fields = {
      overrides: { alpha: "1.0.0", "micromark-extension-math": "npm:micromark-extension-llm-math@3.1.0" },
      patchedDependencies: { "alpha@1.0.0": "packages/gui/_root/patches/alpha@1.0.0.patch" },
    };
    expect(applyGuiDependencyFields(dir, fields)).toBe(true);
    const written = readFileSync(pkgPath, "utf8");
    expect(written).toContain('\\u2014'); // non-ASCII stays escaped like the committed file
    expect(JSON.parse(written)).toEqual({ ...original, ...fields });
    // second apply: identical content → no write, and the file is untouched byte-for-byte
    expect(applyGuiDependencyFields(dir, fields)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(written);
  });
});

describe("collectDependencyGuardNames", () => {
  test("own covers root + every packages/* outside the vendored gui tree; vendored covers packages/gui/*", () => {
    const { own, vendored } = collectDependencyGuardNames(REPO);
    expect(own.has("zod")).toBe(true); // root dependency
    expect(own.has("effect")).toBe(true); // packages/gui-server dependency (openseek's own server)
    expect(vendored.has("react")).toBe(true); // packages/gui/web dependency
    expect(vendored.has("vite-plus")).toBe(true); // vendored web devDependency
  });
});

describe("regenerates the committed root package.json", () => {
  const skip = !existsSync(join(UPSTREAM, "pnpm-lock.yaml"));
  test.skipIf(skip)("generated fields equal the committed overrides/patchedDependencies exactly", () => {
    const { own, vendored } = collectDependencyGuardNames(REPO);
    const fields = generateGuiDependencyFields({
      lockText: readFileSync(join(UPSTREAM, "pnpm-lock.yaml"), "utf8"),
      workspaceText: readFileSync(join(UPSTREAM, "pnpm-workspace.yaml"), "utf8"),
      bunLockText: readFileSync(join(REPO, "bun.lock"), "utf8"),
      ownDependencyNames: own,
      vendoredDependencyNames: vendored,
    });
    const committed = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    // key order matters: JSON.stringify comparison is order-sensitive
    expect(JSON.stringify(fields.overrides)).toBe(JSON.stringify(committed.overrides));
    expect(JSON.stringify(fields.patchedDependencies)).toBe(JSON.stringify(committed.patchedDependencies));
    // and applying them to the repo is a no-op (file stays byte-identical)
    expect(applyGuiDependencyFields(REPO, fields)).toBe(false);
  });
});