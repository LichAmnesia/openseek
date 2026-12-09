// The user's keyboard shortcuts as upstream keeps them: a JSON array of rules in one file,
// merged over the built-in defaults (a saved rule replaces every default for its command).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { KeybindingsConfigError } from "@openseek-gui/contracts";
import {
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  DEFAULT_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@openseek-gui/shared/keybindings";

type Rule = { key: string; command: string; when?: string };
type Target = { key: string; command: string; when?: string };

/** Two rules are the same when they parse alike ("cmd+k" and "meta+k", spacing in `when`). */
const identity = (rule: Rule) => JSON.stringify(compileResolvedKeybindingRule(rule as never) ?? rule);
const same = (a: Rule, b: Rule) => identity(a) === identity(b);
const ruleOf = (input: Target): Rule =>
  input.when === undefined ? { key: input.key, command: input.command } : { key: input.key, command: input.command, when: input.when };

export class KeybindingsStore {
  private readonly listeners = new Set<() => void>();

  constructor(readonly path: string) {}

  /** The saved rules; a missing or unreadable file is no rules. */
  rules(): Rule[] {
    if (!existsSync(this.path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8"));
      return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.key === "string") : [];
    } catch {
      return [];
    }
  }

  resolved() {
    return mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(this.rules() as never));
  }

  snapshot() {
    return { keybindings: this.resolved(), issues: [] };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  upsert(input: Target & { replace?: Target }) {
    const rules = this.rules();
    const rule = ruleOf(input);
    const replace = input.replace ? ruleOf(input.replace) : null;
    if (!compileResolvedKeybindingRule(rule as never)) {
      throw new KeybindingsConfigError({ configPath: this.path, detail: `Invalid shortcut "${rule.key}".` });
    }
    // The first saved rule for a command would hide its other defaults; keep them alongside.
    const siblings =
      rules.some((r) => r.command === rule.command) || (replace && replace.command !== rule.command)
        ? []
        : (DEFAULT_KEYBINDINGS as readonly Rule[]).filter(
            (d) => d.command === rule.command && !same(d, rule) && !(replace && same(d, replace)),
          );
    const kept = rules.filter((r) => !same(r, rule) && !(replace && same(r, replace)));
    this.write([...siblings, ...kept, rule]);
    return this.snapshot();
  }

  remove(input: Target) {
    const target = ruleOf(input);
    this.write(this.rules().filter((r) => !same(r, target)));
    return this.snapshot();
  }

  private write(rules: Rule[]) {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(rules, null, 2)}\n`);
    renameSync(tmp, this.path);
    for (const listener of this.listeners) listener();
  }
}
