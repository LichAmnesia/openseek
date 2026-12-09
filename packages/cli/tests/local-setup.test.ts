import { describe, expect, test } from "bun:test";
import type { ProbeResult } from "@openseek/provider";
import { runDoctorProbe } from "../src/doctor.ts";
import { chooseModel, parseLocalFlags } from "../src/local-setup.ts";

const ep = (ids: string[]): ProbeResult => ({
  ok: true,
  baseURL: "http://h:8000/v1",
  server: "vllm",
  models: ids.map((id) => ({ id })),
  latencyMs: 1,
});

describe("openseek local", () => {
  test("parseLocalFlags", () => {
    const f = parseLocalFlags(["10.0.0.5:8000", "--model", "q", "--no-test", "--dry-run"]);
    expect(f).toMatchObject({ url: "10.0.0.5:8000", model: "q", test: false, dryRun: true, keepKey: false });
  });

  test("chooseModel: explicit, single, interactive, missing", () => {
    expect(chooseModel(ep(["a", "b"]), "b", null).model).toBe("b");
    expect(chooseModel(ep(["a", "b"]), "zzz", null).model).toBeNull();
    expect(chooseModel(ep(["only"]), undefined, () => "2").model).toBe("only");
    expect(chooseModel(ep(["a", "b", "c"]), undefined, () => "3").model).toBe("c");
    expect(chooseModel(ep(["a", "b"]), undefined, () => "").model).toBe("a");
    expect(chooseModel(ep(["a", "b"]), undefined, null).model).toBe("a");
    expect(chooseModel(ep([]), undefined, null).model).toBeNull();
  });
});

describe("doctor endpoint check", () => {
  test("flags a configured model the server does not serve", async () => {
    const KEYS = ["OPENSEEK_PROVIDER", "OPENSEEK_MODEL", "OPENSEEK_BASE_URL"] as const;
    const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    process.env.OPENSEEK_PROVIDER = "vllm";
    process.env.OPENSEEK_MODEL = "gone-model";
    process.env.OPENSEEK_BASE_URL = "http://h:8000/v1";
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      const ok = await runDoctorProbe("/tmp/doctor-probe-ws", async () => ep(["qwen38"]));
      expect(ok).toBe(false);
      expect(logs.join("\n")).toContain("not served here");
      const ok2 = await runDoctorProbe("/tmp/doctor-probe-ws", async () => ({ ...ep([]), ok: false, error: "refused" }));
      expect(ok2).toBe(false);
    } finally {
      console.log = orig;
      for (const k of KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });
});
