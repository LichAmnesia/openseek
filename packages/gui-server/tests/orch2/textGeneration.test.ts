import { describe, expect, test } from "bun:test";
import { selectionFor, textGeneration } from "../../src/orch2/textGeneration.ts";

const signal = new AbortController().signal;

function harness(settings: Record<string, unknown>) {
  const calls: string[] = [];
  const writers = textGeneration({
    settings: () => settings,
    generate: async (id, model) => {
      calls.push(`generate:${id}:${model}`);
      return " from api ";
    },
    openseek: async (_prompt, _signal, model) => {
      calls.push(`openseek:${model ?? "default"}`);
      return "from openseek";
    },
    lookup: (id) => (id === "claudeAgent" ? { driver: "claudeAgent", binary: "/bin/claude" } : null),
    run: async (binary, args) => {
      calls.push(`run:${binary}:${args.join(" ")}`);
      return "from cli\n";
    },
  });
  return { writers, calls };
}

describe("textGeneration", () => {
  test("a role's own pin wins over the general selection", () => {
    const settings = {
      textGenerationModelSelection: { instanceId: "openseek", model: "default" },
      sourceControlWriterModelSelection: { instanceId: "claudeAgent", model: "haiku" },
      reviewGuideModelSelection: null,
    };
    expect(selectionFor(settings, "sourceControl")).toEqual({ instanceId: "claudeAgent", model: "haiku" });
    expect(selectionFor(settings, "reviewGuide")).toEqual({ instanceId: "openseek", model: "default" });
  });

  test("routes to a text generator, a CLI, or OpenSeek", async () => {
    const api = harness({ textGenerationModelSelection: { instanceId: "gen1", model: "m" }, textGenerators: { gen1: {} } });
    expect(await api.writers.complete("text", "p", signal)).toBe("from api");
    expect(api.calls).toEqual(["generate:gen1:m"]);

    const cli = harness({ textGenerationModelSelection: { instanceId: "claudeAgent", model: "haiku" } });
    expect(await cli.writers.complete("text", "p", signal)).toBe("from cli");
    expect(cli.calls).toEqual(["run:/bin/claude:-p --output-format text --model haiku p"]);

    const own = harness({ textGenerationModelSelection: { instanceId: "openseek", model: "qwen" } });
    expect(await own.writers.complete("text", "p", signal)).toBe("from openseek");
    expect(own.calls).toEqual(["openseek:qwen"]);
  });

  test("an unavailable choice falls back to OpenSeek; a disabled generator writes nothing", async () => {
    const missing = harness({ textGenerationModelSelection: { instanceId: "codex", model: "x" } });
    expect(await missing.writers.complete("text", "p", signal)).toBe("from openseek");
    expect(missing.calls).toEqual(["openseek:default"]);

    const off = harness({ textGenerationModelSelection: { instanceId: "gen1", model: "m" }, textGenerators: { gen1: { enabled: false } } });
    expect(await off.writers.complete("text", "p", signal)).toBeNull();
  });
});

describe("settings defaults", () => {
  test("upstream's unchosen defaults give way to OpenSeek's", async () => {
    const { dropUpstreamDefaults } = await import("../../src/rpc/settings.ts");
    const old = {
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "low" }] },
      branchNamePrefix: "t3",
      threadTitleInstructions: "x",
    };
    expect(dropUpstreamDefaults(old)).toEqual({ threadTitleInstructions: "x" });
    const chosen = { textGenerationModelSelection: { instanceId: "codex", model: "gpt-6" }, branchNamePrefix: "me" };
    expect(dropUpstreamDefaults(chosen)).toEqual(chosen);
  });
});
