import { describe, expect, test } from "bun:test";
import { createLspRouter, type LspDiagnostic, type LspProbe } from "../src/index.ts";

function fakeProbe(diags: LspDiagnostic[]): LspProbe {
  return async () => diags;
}

describe("createLspRouter", () => {
  test("routes .ts to the tsc probe", async () => {
    const tsc = fakeProbe([
      { file: "x.ts", line: 1, col: 1, severity: "error", message: "boom" },
    ]);
    const router = createLspRouter({ tsc });
    const out = await router.probe("x.ts");
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toBe("boom");
  });

  test("routes other JS family extensions to tsc probe too", async () => {
    let calls = 0;
    const tsc: LspProbe = async () => {
      calls += 1;
      return [];
    };
    const router = createLspRouter({ tsc });
    for (const f of ["a.tsx", "b.js", "c.jsx", "d.mjs", "e.cjs"]) {
      await router.probe(f);
    }
    expect(calls).toBe(5);
  });

  test("a server not on PATH resolves to [] with a not-installed status", async () => {
    const router = createLspRouter({
      which: () => null,
      tsc: async () => [{ file: "x", line: 1, col: 1, severity: "error", message: "should not see" }],
    });
    for (const [f, server] of [["a.py", "pyright"], ["b.go", "gopls"], ["c.rs", "rust-analyzer"], ["d.cpp", "clangd"], ["e.h", "clangd"]] as const) {
      expect(await router.probe(f)).toEqual([]);
      const r = await router.probeDetailed?.(f);
      expect(r?.status.state).toBe("not-installed");
      expect(r?.status.server).toBe(server);
      expect(r?.status.hint).toBeTruthy();
    }
  });

  test("unknown extensions are unsupported, not errors", async () => {
    const router = createLspRouter({ which: () => "/bin/x" });
    expect(await router.probeDetailed?.("a.zig")).toEqual({ diagnostics: [], status: { state: "unsupported" } });
    expect(await router.probe("Makefile")).toEqual([]);
  });

  test("routes each family to its binary, argv and languageId", async () => {
    const seen: Record<string, { argv: string[]; languageId: string }> = {};
    const router = createLspRouter({
      which: (bin) => (bin === "basedpyright-langserver" ? null : `/usr/bin/${bin}`),
      runClient: async (o) => {
        seen[o.filePath] = { argv: o.argv, languageId: o.languageId };
        return { diagnostics: [{ file: o.filePath, line: 1, col: 1, severity: "error", message: "m" }], outcome: "ok" };
      },
    });
    for (const f of ["a.py", "a.pyi", "b.go", "c.rs", "d.c", "e.CPP", "f.hpp"]) {
      expect(await router.probe(f)).toHaveLength(1);
    }
    expect(seen["a.py"]).toEqual({ argv: ["/usr/bin/pyright-langserver", "--stdio"], languageId: "python" });
    expect(seen["b.go"]).toEqual({ argv: ["/usr/bin/gopls", "serve"], languageId: "go" });
    expect(seen["c.rs"]).toEqual({ argv: ["/usr/bin/rust-analyzer"], languageId: "rust" });
    expect(seen["d.c"]?.languageId).toBe("c");
    expect(seen["e.CPP"]?.languageId).toBe("cpp");
    expect(seen["f.hpp"]?.argv[0]).toBe("/usr/bin/clangd");
  });

  test("basedpyright wins over pyright when both are installed", async () => {
    const seen: string[][] = [];
    const router = createLspRouter({
      which: (bin) => `/b/${bin}`,
      runClient: async (o) => {
        seen.push(o.argv);
        return { diagnostics: [], outcome: "ok" };
      },
    });
    await router.probe("a.py");
    expect(seen[0]?.[0]).toBe("/b/basedpyright-langserver");
  });

  test("a binary that gives no answer is failed, so the tool can say the file went unchecked", async () => {
    const router = createLspRouter({
      which: (bin) => `/b/${bin}`,
      runClient: async () => ({ diagnostics: [], outcome: "server-exit" }),
    });
    const r = await router.probeDetailed?.("c.rs");
    expect(r?.status).toMatchObject({ state: "failed", server: "rust-analyzer", detail: "server-exit" });
  });

  test("DI: a probe that throws is swallowed and resolves to []", async () => {
    const router = createLspRouter({
      tsc: async () => {
        throw new Error("boom");
      },
    });
    const out = await router.probe("x.ts");
    expect(out).toEqual([]);
  });
});
