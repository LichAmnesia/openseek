import { listProviders } from "@openseek/provider";
import type { Command, CommandResult } from "../types.ts";

// A variant is the current model at a given reasoning level. Names match the
// status bar; values are the /effort vocabulary that set-effort understands.
const VARIANTS = { off: "low", high: "medium", max: "high" } as const;
type Variant = keyof typeof VARIANTS;

const variants: Command = {
  name: "variants",
  description: "List the current model's reasoning variants; `/variants <off|high|max>` switches.",
  category: "config",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const wanted = ctx.args?.[0];
    if (wanted !== undefined) {
      if (!Object.hasOwn(VARIANTS, wanted)) {
        return { kind: "text", payload: { text: `unknown variant '${wanted}' — use off, high or max.` } };
      }
      const effort = VARIANTS[wanted as Variant];
      if (ctx.session) ctx.session.effort = effort;
      return {
        kind: "action",
        payload: { action: "set-effort", text: `variant → ${wanted}`, data: { effort, variant: wanted } },
      };
    }
    const current = (Object.keys(VARIANTS) as Variant[]).find((v) => VARIANTS[v] === ctx.session?.effort);
    const lines = (Object.keys(VARIANTS) as Variant[]).map((v) => `  ${v === current ? "*" : " "} ${v}`);
    const model = ctx.session?.model;
    const provider = listProviders().find((p) => p.id === ctx.state?.currentProvider);
    if (model && provider && !provider.capability(model).supportsThinking) {
      lines.push(`  (${model} has no reasoning output, so these have no effect on it)`);
    }
    return { kind: "text", payload: { text: `variants:\n${lines.join("\n")}`, data: { current } } };
  },
};

export default variants;
