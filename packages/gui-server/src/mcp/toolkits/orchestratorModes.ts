// How a child's modes, provider and model follow from its parent's (upstream apps/server/src/mcp/
// delegatedTaskModes.ts and the target resolution in OrchestratorMcpService.ts @962ed9cb), as
// plain functions that throw McpToolError instead of failing an Effect.
import {
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  resolveProjectProviderInstanceEnabled,
} from "@openseek-gui/contracts";
import { getProviderOptionCurrentValue } from "@openseek-gui/shared/model";

import { McpToolError } from "../server.ts";

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type InteractionMode = "default" | "plan";

/** The option id the ACP adapter reads as the agent's own session mode (provider-acp sessionConfig). */
const ACP_SESSION_MODE_OPTION_ID = "_t3/session-mode";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: string): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
    default:
      return 0;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: string): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: string,
  requested: string | undefined,
  target?: { readonly instanceId: string; readonly supportedRuntimeModes: ReadonlyArray<string> | undefined },
): RuntimeMode {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    throw new McpToolError(`Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`);
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return resolved as RuntimeMode;
  }
  if (!inherited) {
    throw new McpToolError(
      `Provider ${target?.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
    );
  }
  return (supported
    .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
    .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
    "approval-required") as RuntimeMode;
}

/** The same, for interaction modes. */
export function resolveInteractionMode(parentMode: string, requested: string | undefined): InteractionMode {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  if (interactionModeRank(resolved) > interactionModeRank(parentMode)) {
    throw new McpToolError(`Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`);
  }
  return resolved as InteractionMode;
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and OpenSeek cannot
 * rank it against one. So only a full-access caller may pick one. `held` is the selection the
 * caller already runs with; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: string;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): void {
  if (input.callerRuntimeMode === "full-access") return;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  if (pick !== undefined) {
    throw new McpToolError(
      `Option ${pick.id} sets the agent's own mode, which OpenSeek cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
    );
  }
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: { readonly task: string; readonly role?: string | undefined }): string {
  return input.role === undefined || input.role === "general"
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}

// ---- providers and models

export interface ProviderModel {
  readonly slug: string;
  readonly name: string;
  readonly isCustom?: boolean;
  readonly isLegacy?: boolean;
  readonly subProvider?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly capabilities?: { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> } | null;
}

/** A provider snapshot as `server.getConfig` lists it. */
export interface ProviderSnapshot {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string | null;
  readonly enabled: boolean;
  readonly installed?: boolean;
  readonly status?: string;
  readonly message?: string;
  readonly availability?: string;
  readonly unavailableReason?: string;
  readonly auth?: { readonly status?: string };
  readonly models: ReadonlyArray<ProviderModel>;
  readonly supportedRuntimeModes?: ReadonlyArray<string>;
}

export type WireSettings = Record<string, unknown>;

export interface ModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
}

export interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<string> | undefined;
}

/**
 * Large catalogs can list hundreds of models, so agents get a short list by default and search
 * for the rest. These providers have small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse", "openseek"]);
export const LISTED_MODEL_LIMIT = 8;

export function providerEnabledForProject(settings: WireSettings, projectId: string | null, instanceId: string): boolean {
  return resolveProjectProviderInstanceEnabled(
    {
      providerInstances: (settings.providerInstances ?? {}) as never,
      projectSettingsOverrides: (settings.projectSettingsOverrides ?? {}) as never,
    },
    projectId as never,
    instanceId as never,
  );
}

export function providerConstraints(provider: ProviderSnapshot | undefined): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (provider === undefined) return constraints;
  if (provider.availability === "unavailable") {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    return constraints;
  }
  if (provider.installed === false) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth?.status === "unauthenticated") constraints.push("Provider is not authenticated.");
  return constraints;
}

export const advertisedModel = (provider: ProviderSnapshot, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

/** Older selections can still hold options a model does not declare. */
export function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Skip checks without descriptors; reject duplicate ids because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (descriptor.type === "select" && !descriptor.options.some((choice) => choice.id === selection.value)) {
      problems.push(`Option ${selection.id} must be one of: ${descriptor.options.map((choice) => choice.id).join(", ")}.`);
    }
  }
  return problems;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
export function capabilityModelOption(descriptor: ProviderOptionDescriptor) {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values: descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
export function listCapabilityModels(input: {
  readonly provider: ProviderSnapshot;
  readonly preferences: { readonly hiddenModels?: ReadonlyArray<string>; readonly modelOrder?: ReadonlyArray<string> } | undefined;
  readonly isPinned: (model: ProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder?.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.normalize("NFD").toLowerCase();
  const providerWords = new Set([...providerText.split(/\s+/), ...providerText.split(/[^\p{L}\p{N}\p{M}]+/u)]);
  const modelText = (model: ProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.normalize("NFD").toLowerCase();
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(FULL_CATALOG_DRIVERS.has(input.provider.driver) ? current : current.slice(0, LISTED_MODEL_LIMIT));
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** The provider instance, model and options a child runs with, from the caller's target. */
export function resolveTarget(input: {
  readonly parent: {
    readonly projectId: string;
    readonly runtimeMode: string;
    readonly modelSelection: ModelSelection;
  };
  readonly target:
    | {
        readonly providerInstanceId?: string | undefined;
        readonly driverKind?: string | undefined;
        readonly model?: string | undefined;
        readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
      }
    | undefined;
  readonly providers: ReadonlyArray<ProviderSnapshot>;
  readonly settings: WireSettings;
}): ResolvedTarget {
  const inherited = input.parent.modelSelection;
  const requestedDriver = input.target?.driverKind;
  let instanceId = input.target?.providerInstanceId;
  if (instanceId === undefined && requestedDriver !== undefined) {
    const candidates = input.providers.filter((provider) => provider.driver === requestedDriver);
    if (candidates.length === 0) {
      throw new McpToolError(`No provider is registered for driver ${requestedDriver}.`);
    }
    const healthy = candidates.filter((candidate) => providerConstraints(candidate).length === 0);
    const inheritedCandidate = healthy.find((candidate) => candidate.instanceId === inherited.instanceId);
    const ordered = [
      ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
      ...healthy.filter((candidate) => candidate !== inheritedCandidate),
    ];
    instanceId = ordered.find((candidate) =>
      providerEnabledForProject(input.settings, input.parent.projectId, candidate.instanceId),
    )?.instanceId;
    if (instanceId === undefined) {
      throw new McpToolError(
        healthy.length === 0
          ? `No available provider instance for driver ${requestedDriver}.`
          : `No instance of driver ${requestedDriver} is enabled for this project.`,
      );
    }
  }
  instanceId ??= inherited.instanceId;
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) throw new McpToolError(`Provider instance ${instanceId} is not registered.`);
  if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
    throw new McpToolError(`Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`);
  }
  const constraints = [
    ...providerConstraints(provider),
    ...(providerEnabledForProject(input.settings, input.parent.projectId, instanceId)
      ? []
      : ["Provider instance is disabled for this project."]),
  ];
  if (constraints.length > 0) {
    throw new McpToolError(`Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`);
  }
  const requestedModel = input.target?.model;
  const model =
    requestedModel ?? (instanceId === inherited.instanceId ? inherited.model : provider.models[0]?.slug);
  if (model === undefined) throw new McpToolError(`Provider ${instanceId} has no model available for inheritance.`);
  // A provider that lists no models accepts any slug.
  if (requestedModel !== undefined && provider.models.length > 0 && advertisedModel(provider, model) === undefined) {
    throw new McpToolError(
      `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`,
    );
  }
  const advertised = advertisedModel(provider, model);
  const descriptors = advertised?.capabilities?.optionDescriptors;
  const requestedOptions = input.target?.options;
  if (requestedOptions !== undefined) {
    const invalid = invalidOptionSelections(requestedOptions, descriptors);
    if (invalid.length > 0) {
      throw new McpToolError(`Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`);
    }
  }
  refuseAgentModePick({
    callerRuntimeMode: input.parent.runtimeMode,
    picked: requestedOptions,
    descriptors: descriptors ?? [],
    held: instanceId === inherited.instanceId ? inherited.options : undefined,
  });
  const inheritsOptions =
    instanceId === inherited.instanceId &&
    (advertised?.slug ?? model) === (advertisedModel(provider, inherited.model)?.slug ?? inherited.model);
  let options = inheritsOptions ? knownOptions(inherited.options, descriptors) : undefined;
  if (requestedOptions !== undefined) {
    const selections = new Map(
      (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [selection.id, selection]),
    );
    for (const selection of requestedOptions) selections.set(selection.id, selection);
    options = [...selections.values()];
  }
  return {
    modelSelection: { instanceId, model: advertised?.slug ?? model, ...(options === undefined ? {} : { options }) },
    supportedRuntimeModes: provider.supportedRuntimeModes,
  };
}
