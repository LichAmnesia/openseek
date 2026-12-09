// Secret settings fields beyond MCP servers: provider API keys, text generator keys, usage
// limit management keys, cloud speech credentials, device host tokens and sensitive provider
// environment variables. Same contract as T3 Code (962ed9cb): the value lives in the secret
// file; settings.json and the wire carry a field as SECRET_REDACTED (an environment variable
// as `{value: "", valueRedacted: true}`), and sending that back keeps the stored secret.
import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  CloudSpeechCredentials,
  EasDeviceHostConfig,
  isSecretReference,
  secretSettingsFields,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
} from "@openseek-gui/contracts";

export const SECRET_REDACTED = "••••••";

type Fields = Record<string, unknown>;
type Settings = Record<string, unknown>;

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

const providerSecretFields = new Map<string, readonly string[]>([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
]);
const textGeneratorFields = secretSettingsFields(TextGeneratorConfig);
const usageLimitFields = secretSettingsFields(UsageLimitSourceConfig);
const easFields = secretSettingsFields(EasDeviceHostConfig);
const simlockFields = secretSettingsFields(SimlockDeviceHostConfig);
// Every credential is secret here, though the schema marks none of them.
const voiceFields = Object.keys(CloudSpeechCredentials.fields);

/** One secret slot: a field value (or one server host's value), or a sensitive variable. */
export interface SecretSlot {
  readonly name: string;
  readonly kind: "field" | "environment";
  /** The literal held; "" when none. */
  readonly value: string;
  /** The client sent the redacted form back: keep what is stored. */
  readonly redacted: boolean;
}

/** Maps each slot to the literal it should hold; `null` marks it redacted. */
type SlotMapper = (slot: SecretSlot) => string | null;

function mapFields(fields: Fields, secretFields: readonly string[], prefix: string, map: SlotMapper): Fields {
  const next = { ...fields };
  for (const field of secretFields) {
    if (!(field in next)) continue;
    const value = next[field];
    const slot = (literal: string, host: string | null): string => {
      const name = `${prefix}-${encode(field)}${host === null ? "" : `-${encode(host)}`}`;
      const result = map({ name, kind: "field", value: literal === SECRET_REDACTED ? "" : literal, redacted: literal === SECRET_REDACTED });
      return result === null ? SECRET_REDACTED : result;
    };
    if (typeof value === "string") next[field] = slot(value, null);
    else if (value !== null && typeof value === "object" && !Array.isArray(value) && !isSecretReference(value)) {
      next[field] = Object.fromEntries(
        Object.entries(value).map(([host, entry]) => [
          host,
          typeof entry === "string" ? slot(entry, host.trim().toLowerCase()) : entry,
        ]),
      );
    }
  }
  return next;
}

const record = (value: unknown): Record<string, Fields> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, Fields>) : {};

/** `settings` with every secret slot passed through `map`. */
export function mapFieldSecrets(settings: Settings, map: SlotMapper): Settings {
  const providerInstances = Object.fromEntries(
    Object.entries(record(settings.providerInstances)).map(([id, instance]) => {
      const driver = String(instance.driver);
      const config = instance.config;
      const environment = Array.isArray(instance.environment) ? (instance.environment as Fields[]) : undefined;
      return [
        id,
        {
          ...instance,
          ...(config !== null && typeof config === "object" && !Array.isArray(config)
            ? { config: mapFields(config as Fields, providerSecretFields.get(driver) ?? [], `provider-config-${encode(id)}-${encode(driver)}`, map) }
            : {}),
          ...(environment
            ? {
                environment: environment.map((variable) => {
                  if (variable.sensitive !== true || typeof variable.value !== "string") return variable;
                  const { valueRedacted, ...rest } = variable;
                  const redacted = valueRedacted === true && variable.value === "";
                  const result = map({
                    name: `provider-env-${encode(id)}-${encode(String(variable.name))}`,
                    kind: "environment",
                    value: redacted ? "" : variable.value,
                    redacted,
                  });
                  return result === null ? { ...rest, value: "", valueRedacted: true } : { ...rest, value: result };
                }),
              }
            : {}),
        },
      ];
    }),
  );
  const group = (key: string, fields: readonly string[], prefix: string) =>
    Object.fromEntries(
      Object.entries(record(settings[key])).map(([id, entry]) => [id, mapFields(entry, fields, `${prefix}-${encode(id)}`, map)]),
    );
  const hosts = (key: string, fields: readonly string[], prefix: string) =>
    Array.isArray(settings[key])
      ? (settings[key] as Fields[]).map((host) => mapFields(host, fields, `${prefix}-${encode(String(host.id))}`, map))
      : settings[key];
  return {
    ...settings,
    providerInstances,
    textGenerators: group("textGenerators", textGeneratorFields, "text-generator"),
    usageLimitSources: group("usageLimitSources", usageLimitFields, "usage-limit-source"),
    easDeviceHosts: hosts("easDeviceHosts", easFields, "device-host"),
    simlockDeviceHosts: hosts("simlockDeviceHosts", simlockFields, "simlock-device-host"),
    ...(settings.cloudSpeechCredentials
      ? { cloudSpeechCredentials: mapFields(settings.cloudSpeechCredentials as Fields, voiceFields, "voice-cloud", map) }
      : {}),
  };
}

/** Where each kept secret is sent: a changed address drops the kept secret. */
const DESTINATIONS: ReadonlyArray<readonly [group: string, secret: string, url: string, list: boolean]> = [
  ["textGenerators", "apiKey", "baseUrl", false],
  ["usageLimitSources", "managementKey", "url", false],
  ["simlockDeviceHosts", "agentToken", "gatewayUrl", true],
];

const sameAddress = (a: unknown, b: unknown) => {
  const norm = (url: unknown) => {
    if (typeof url !== "string" || !URL.canParse(url)) return url;
    const parsed = new URL(url);
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.href;
  };
  return norm(a) === norm(b);
};

/** `next` with a kept (redacted) secret cleared where the address it goes to changed. */
export function withoutRedirectedSecrets(current: Settings, next: Settings): Settings {
  const out = { ...next };
  for (const [group, secret, url, list] of DESTINATIONS) {
    if (list) {
      if (!Array.isArray(next[group])) continue;
      const before = new Map(((current[group] as Fields[] | undefined) ?? []).map((host) => [host.id, host]));
      out[group] = (next[group] as Fields[]).map((host) => {
        const saved = before.get(host.id);
        return saved && host[secret] === SECRET_REDACTED && !sameAddress(saved[url], host[url]) ? { ...host, [secret]: "" } : host;
      });
    } else {
      const before = record(current[group]);
      out[group] = Object.fromEntries(
        Object.entries(record(next[group])).map(([id, entry]) => {
          const saved = before[id];
          return [id, saved && entry[secret] === SECRET_REDACTED && !sameAddress(saved[url], entry[url]) ? { ...entry, [secret]: "" } : entry];
        }),
      );
    }
  }
  return out;
}

export type FieldSecretChange =
  | { readonly kind: "write"; readonly secretName: string; readonly value: string }
  | { readonly kind: "remove"; readonly secretName: string };

/**
 * Moves literals out of `next` into secret writes; a redacted slot keeps its stored secret when
 * there is one, and a slot gone or emptied since `current` removes it. A slot holding a secret
 * comes back redacted, so the stored form, settings.json and the wire all show it that way.
 */
export function planFieldSecrets(
  current: Settings,
  next: Settings,
  stored: ReadonlyMap<string, string>,
): { settings: Settings; changes: FieldSecretChange[] } {
  const changes: FieldSecretChange[] = [];
  const kept = new Set<string>();
  const settings = mapFieldSecrets(withoutRedirectedSecrets(current, next), (slot) => {
    if (slot.redacted) {
      if (!stored.has(slot.name)) return "";
      kept.add(slot.name);
      return null;
    }
    if (slot.value === "") return "";
    kept.add(slot.name);
    changes.push({ kind: "write", secretName: slot.name, value: slot.value });
    return null;
  });
  mapFieldSecrets(current, (slot) => {
    if (!kept.has(slot.name) && stored.has(slot.name)) changes.push({ kind: "remove", secretName: slot.name });
    return slot.value;
  });
  return { settings, changes };
}

/** The wire form: a slot with a stored secret shows redacted. */
export function redactFieldSecrets(settings: Settings, stored: ReadonlyMap<string, string>): Settings {
  return mapFieldSecrets(settings, (slot) => (stored.has(slot.name) ? null : slot.value));
}

/** Stored secrets filled in, for the server's own use; never for the wire. */
export function materializeFieldSecrets(settings: Settings, stored: ReadonlyMap<string, string>): Settings {
  return mapFieldSecrets(settings, (slot) => stored.get(slot.name) ?? slot.value);
}
