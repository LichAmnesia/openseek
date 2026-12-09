/** @jsxImportSource @opentui/solid */
// First-run onboarding wizard (Phase 2).
//
// Three steps: provider → apiKey → model → done. Drives the pure state
// machine in `wizard-logic.ts`. Only one of the three step branches is
// rendered at a time so we always have exactly one focused element.
//
// The component intentionally OWNS no persistence — it calls
// `props.onComplete(result)` and lets the caller decide where to write.

import { Show, createEffect, createMemo, createSignal, type JSX } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { defaultTheme } from "../theme.ts";
import type { ProviderModelInfo } from "@openseek/provider";
import {
  advanceStep,
  initialWizardState,
  isLocalProvider,
  toResult,
  type WizardProviderInfo,
  type WizardResult,
  type WizardState,
  type WizardStep,
} from "./wizard-logic.ts";
import {
  ApiKeyStep,
  BaseUrlStep,
  ModelStep,
  ProviderStep,
} from "./wizard-steps.tsx";

export type { WizardProviderInfo, WizardResult } from "./wizard-logic.ts";

export interface WizardProps {
  /** Initial values (from existing config — used as defaults). */
  initial?: {
    provider?: string;
    model?: string;
    apiKey?: string;
    baseURL?: string;
  };
  /** Available providers to pick from — caller passes the full registry. */
  providers: WizardProviderInfo[];
  /**
   * Where the wizard begins. Default "provider" (full first-run flow).
   * Phase 3: `/model` jumps to "model"; `/provider` keeps "provider" but
   * with seeded values so the user can re-pick without re-typing the key.
   */
  initialStep?: WizardStep;
  /** Called once the wizard finishes. Persistence is the caller's job. */
  onComplete: (result: WizardResult) => void;
  /** Called when user aborts (Ctrl+C / Esc). */
  onCancel?: () => void;
  /**
   * Live model discovery for local providers: called with the entered base
   * URL when the model step opens. Resolves to the server's models, or
   * rejects with a readable error (the step then falls back to free text).
   */
  fetchModels?: (baseURL: string) => Promise<ProviderModelInfo[]>;
}

export function Wizard(props: WizardProps): JSX.Element {
  const seedProvider =
    props.initial?.provider &&
    props.providers.some((p) => p.id === props.initial?.provider)
      ? props.initial.provider
      : (props.providers[0]?.id ?? "");

  const [state, setState] = createSignal<WizardState>(
    initialWizardState({
      step: props.initialStep ?? "provider",
      provider: seedProvider,
      baseURL: props.initial?.baseURL ?? "",
      apiKey: props.initial?.apiKey ?? "",
      model: props.initial?.model ?? "",
    }),
  );

  // Esc / Ctrl+C aborts. Step navigation (arrows, Enter) is handled by the
  // focused <select> / <input> directly.
  useKeyboard((evt) => {
    if (evt.name === "escape" || (evt.ctrl && evt.name === "c")) {
      props.onCancel?.();
    }
  });

  // Local providers: ask the server which models it serves once the model
  // step opens, so nobody has to type `qwen38-exl3-ple8` from memory.
  const [discovered, setDiscovered] = createSignal<ProviderModelInfo[]>([]);
  const [discoverNote, setDiscoverNote] = createSignal("");
  createEffect(() => {
    const s = state();
    if (s.step !== "model" || !props.fetchModels || !isLocalProvider(s.provider, props.providers)) return;
    const url = s.baseURL;
    setDiscovered([]);
    setDiscoverNote(`asking ${url} for its models…`);
    props.fetchModels(url).then(
      (models) => {
        if (state().baseURL !== url) return;
        setDiscovered(models);
        setDiscoverNote(models.length > 0 ? `${models.length} model(s) served by ${url}` : `${url} lists no models — type the id`);
      },
      (err: unknown) => {
        if (state().baseURL !== url) return;
        setDiscoverNote(`could not list models (${err instanceof Error ? err.message : String(err)}) — type the id`);
      },
    );
  });
  const modelProvider = () => {
    const p = providerById(props.providers, state().provider);
    const list = discovered();
    return p && list.length > 0 ? { ...p, availableModels: list, defaultModel: list[0]?.id ?? p.defaultModel } : p;
  };

  const advance = () => {
    setState((s) => {
      const next = advanceStep(s, props.providers);
      if (next.step === "done" && s.step !== "done") {
        // Defer so the render commits before the caller tears the renderer down.
        queueMicrotask(() => props.onComplete(toResult(next, props.providers)));
      }
      return next;
    });
  };

  return (
    <box flexDirection="column" padding={1} flexGrow={1}>
      <Header step={() => state().step} />
      <box flexDirection="column" paddingY={1} flexGrow={1}>
        <Show when={state().step === "provider"}>
          <ProviderStep
            providers={props.providers}
            value={() => state().provider}
            onChange={(id) => setState((s) => ({ ...s, provider: id }))}
            onSubmit={advance}
          />
        </Show>
        <Show when={state().step === "baseUrl"}>
          <BaseUrlStep
            value={() => state().baseURL}
            onChange={(v) => setState((s) => ({ ...s, baseURL: v }))}
            onSubmit={advance}
          />
        </Show>
        <Show when={state().step === "apiKey"}>
          <ApiKeyStep
            providerId={() => state().provider}
            value={() => state().apiKey}
            onChange={(v) => setState((s) => ({ ...s, apiKey: v }))}
            onSubmit={advance}
          />
        </Show>
        <Show when={state().step === "model"}>
          <Show when={discoverNote() !== "" && isLocalProvider(state().provider, props.providers)}>
            <text fg={defaultTheme.dim}>{discoverNote()}</text>
          </Show>
          <ModelStep
            provider={modelProvider}
            value={() => state().model}
            onChange={(v) => setState((s) => ({ ...s, model: v }))}
            onSubmit={advance}
          />
        </Show>
      </box>
      <text fg={defaultTheme.dim}>Esc / Ctrl+C to cancel</text>
    </box>
  );
}

function providerById(
  providers: WizardProviderInfo[],
  id: string,
): WizardProviderInfo | undefined {
  return providers.find((p) => p.id === id);
}

function Header(props: { step: () => string }): JSX.Element {
  // The baseUrl step only exists for requiresBaseURL providers (custom), so
  // steps are labeled by name instead of a fixed N/3 count.
  const label = createMemo(() => {
    switch (props.step()) {
      case "provider":
        return "provider";
      case "baseUrl":
        return "base URL";
      case "apiKey":
        return "API key";
      case "model":
        return "model";
      default:
        return "done";
    }
  });
  return (
    <box flexDirection="column">
      <text fg={defaultTheme.splash}>{`OpenSeek setup — ${label()}`}</text>
      <text fg={defaultTheme.dim}>
        Pick provider, set endpoint/key, choose model. Settings save to ~/.openseek/config.toml.
      </text>
    </box>
  );
}
