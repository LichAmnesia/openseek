// Server settings: upstream's ServerSettings document, persisted as JSON and patched with
// upstream's own applyServerSettingsPatch, so every settings screen reads and writes the
// same shape it does against T3 Code.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  ClientServerSettingsPatch,
  ProviderInstanceMutation,
  ServerSettings,
  ServerSettingsUpdateResult,
} from "@openseek-gui/contracts";
import { applyServerSettingsPatch } from "@openseek-gui/shared/serverSettings";
import * as Schema from "effect/Schema";

import {
  materializeMcpServerSecrets,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "./mcpServerSecrets.ts";
import { applyPolicySettings } from "../orch2/managedPolicy.ts";
import type { ManagedPolicyDocument } from "@openseek-gui/contracts";
import { type FieldSecretChange, materializeFieldSecrets, planFieldSecrets } from "./fieldSecrets.ts";

type Settings = typeof ServerSettings.Type;
type Wire = Record<string, unknown>;

const settingsCodec = Schema.toCodecJson(ServerSettings);
const decodeSettings = Schema.decodeUnknownSync(settingsCodec);
const encodeSettings = Schema.encodeSync(settingsCodec);
const decodePatch = Schema.decodeUnknownSync(Schema.toCodecJson(ClientServerSettingsPatch));
const decodeMutation = Schema.decodeUnknownSync(Schema.toCodecJson(ProviderInstanceMutation));
const encodeUpdateResult = Schema.encodeSync(Schema.toCodecJson(ServerSettingsUpdateResult));

/**
 * Sensitive settings values (MCP variables, API keys, tokens), by secret name. A JSON
 * file only the user can read, beside the settings; settings.json and the wire carry them blank.
 */
export class SecretFile {
  private values: Map<string, string>;

  constructor(private readonly path?: string) {
    let stored: Record<string, unknown> = {};
    if (path && existsSync(path)) {
      try {
        stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      } catch {
        stored = {};
      }
    }
    this.values = new Map(
      Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  }

  all(): ReadonlyMap<string, string> {
    return this.values;
  }

  apply(changes: ReadonlyArray<ReturnType<typeof planMcpServerSecrets>["changes"][number] | FieldSecretChange>): void {
    if (changes.length === 0) return;
    const next = new Map(this.values);
    for (const change of changes) {
      if (change.kind === "write") next.set(change.secretName, change.value);
      else if (change.kind === "remove") next.delete(change.secretName);
      else {
        const value = this.values.get(change.from);
        if (value !== undefined) next.set(change.secretName, value);
      }
    }
    this.values = next;
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.path);
  }
}

export class SettingsStore {
  private settings: Settings;
  readonly secrets: SecretFile;
  private readonly listeners = new Set<(settings: Wire) => void>();

  /**
   * @param path where the document lives; omitted keeps it in memory.
   * @param seedInstances provider instances enabled when the document does not name them yet.
   */
  constructor(
    private readonly path?: string,
    seedInstances: Readonly<Record<string, { driver: string }>> = {},
    /** An administrator's policy: its defaults fill what the user left unset, its locks always win. */
    private readonly policy?: ManagedPolicyDocument,
  ) {
    this.secrets = new SecretFile(path ? path.replace(/\.json$/, "") + ".secrets.json" : undefined);
    let stored: unknown = {};
    if (path && existsSync(path)) {
      try {
        stored = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        stored = {};
      }
    }
    stored = dropUpstreamDefaults(stored);
    let settings: Settings;
    try {
      settings = decodeSettings(stored);
    } catch {
      settings = decodeSettings({});
    }
    if (policy) settings = decodeSettings(applyPolicySettings(encodeSettings(settings) as Wire, stored, policy));
    const missing = Object.entries(seedInstances).filter(
      ([id]) => !Object.hasOwn(settings.providerInstances, id),
    );
    if (missing.length > 0) {
      const encoded = encodeSettings(settings) as Wire;
      encoded.providerInstances = {
        ...(encoded.providerInstances as Wire | undefined),
        ...Object.fromEntries(missing.map(([id, { driver }]) => [id, { driver, enabled: true }])),
      };
      settings = decodeSettings(encoded);
    }
    // A sensitive value typed into the file by hand moves to the secret file on load.
    const planned = planMcpServerSecrets(settings, settings);
    this.secrets.apply(planned.changes.filter((change) => change.kind === "write"));
    this.settings = this.planFields(planned.settings, planned.settings, true);
  }

  /** The wire form of the current settings, sensitive MCP values blanked. */
  get(): Wire {
    return encodeSettings(redactMcpServerSecrets(this.settings)) as Wire;
  }

  /** Settings with the stored MCP secrets filled in, for starting agents; never for the wire. */
  materialized(): Settings {
    const settings = materializeMcpServerSecrets(this.settings, this.secrets.all());
    return materializeFieldSecrets(settings as never, this.secrets.all()) as unknown as Settings;
  }

  /** Applies a client patch (and an optional provider-instance mutation); returns the update result. */
  update(input: { patch: unknown; providerInstanceMutation?: unknown }): unknown {
    let next = applyServerSettingsPatch(this.settings, decodePatch(input.patch) as never);
    if (input.providerInstanceMutation !== undefined) {
      const mutation = decodeMutation(input.providerInstanceMutation);
      const instances = { ...next.providerInstances } as Record<string, unknown>;
      if (mutation.operation === "remove") delete instances[mutation.instanceId];
      else instances[mutation.instanceId] = mutation.instance;
      next = { ...next, providerInstances: instances as Settings["providerInstances"] };
    }
    if (this.policy) {
      // Locked settings keep the administrator's value whatever the patch says.
      const encoded = encodeSettings(next) as Wire;
      next = decodeSettings(applyPolicySettings(encoded, encoded, this.policy));
    }
    const planned = planMcpServerSecrets(this.settings, next);
    this.secrets.apply(planned.changes);
    next = this.planFields(this.settings, planned.settings, false);
    this.settings = next;
    this.persist();
    const wire = this.get();
    for (const listener of this.listeners) listener(wire);
    return encodeUpdateResult(redactMcpServerSecrets(next));
  }

  /** API keys, tokens and sensitive provider variables move to the secret file. */
  private planFields(current: Settings, next: Settings, loading: boolean): Settings {
    const planned = planFieldSecrets(current as never, next as never, this.secrets.all());
    // Loading only moves hand-typed values out; nothing stored is dropped.
    this.secrets.apply(loading ? planned.changes.filter((change) => change.kind === "write") : planned.changes);
    return planned.settings as unknown as Settings;
  }

  onChange(listener: (settings: Wire) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private persist(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.get(), null, 2)}\n`);
    renameSync(temp, this.path);
  }
}

/**
 * Files written before OpenSeek had its own defaults hold upstream's: Codex writing titles and
 * commit messages, and "t3" branch prefixes. Those values were never chosen, so they are dropped
 * and OpenSeek's defaults (its own model, "openseek") apply.
 */
export function dropUpstreamDefaults(stored: unknown): unknown {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return stored;
  const next = { ...(stored as Record<string, unknown>) };
  const selection = next.textGenerationModelSelection as
    | { instanceId?: unknown; model?: unknown; options?: Array<{ id?: unknown; value?: unknown }> }
    | undefined;
  if (
    selection?.instanceId === "codex" &&
    selection.model === "gpt-6-luna" &&
    (selection.options ?? []).every((option) => option.id === "reasoningEffort" && option.value === "low")
  ) {
    delete next.textGenerationModelSelection;
  }
  if (next.branchNamePrefix === "t3") delete next.branchNamePrefix;
  return next;
}
