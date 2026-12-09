// Smaller built-in toolkits (upstream apps/server/src/mcp/toolkits/{theme,feedback,previewControls,
// toolSearch} and McpToolExposure.ts @962ed9cb): OpenSeek's own theme, feedback to its team, a
// thread's preview tabs, and a search over the tools this server offers.
import {
  AgentFeedbackKind,
  clampedPositiveInt,
  EnvironmentThemeFile,
  EnvironmentThemeId,
  NonNegativeInt,
  PreviewTabId,
} from "@openseek-gui/contracts";
import { THEME_GUIDE } from "@openseek-gui/shared/themeCss";
import { MOBILE_DEFAULT_THEME_ID, MOBILE_THEME_IDS } from "@openseek-gui/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type McpCaller, type McpToolDefinition, McpToolError, type RpcCall } from "../server.ts";
import {
  type CallerLookup,
  defineTool,
  hints,
  readSettings,
  requireEnvironmentWriter,
  structured,
} from "./common.ts";

// --- theme ------------------------------------------------------------------------------------

const Appearance = Schema.Literals(["light", "dark", "system"]);

/** Theme defaults clients adopt once per set time; ClientServerSettingsPatch cannot carry them. */
export interface ThemeDefaultsPatch {
  readonly defaultTheme?: string;
  readonly defaultThemeSetAt?: string;
  readonly defaultAppearance?: "light" | "dark" | "system";
  readonly defaultAppearanceSetAt?: string;
}

export interface ThemeToolsDeps {
  readonly rpc: RpcCall;
  readonly caller: CallerLookup;
  /**
   * Saves the theme defaults into server settings, past the client patch filter. Unset, setting a
   * theme fails as unsupported.
   */
  readonly setThemeDefaults?: (patch: ThemeDefaultsPatch) => void | Promise<void>;
}

export function themeTools(deps: ThemeToolsDeps): McpToolDefinition[] {
  return [
    defineTool({
      name: "openseek_theme_read",
      title: "Read themes",
      description:
        "Read OpenSeek's own themes and the guide to restyle it: color roles and CSS selectors. Call before `openseek_theme_set`.",
      parameters: Schema.Struct({
        themeId: Schema.optionalKey(
          EnvironmentThemeId.annotate({ description: "Also return this published theme's file." }),
        ),
      }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async ({ themeId }) => {
        // OpenSeek publishes no environment themes: only the built-ins exist.
        if (themeId !== undefined)
          throw new McpToolError(`Theme "${themeId}" is not a published theme. Known: none.`);
        const settings = await readSettings(deps.rpc);
        return structured({
          current: settings.defaultTheme,
          builtIn: MOBILE_THEME_IDS,
          published: [],
          guide: THEME_GUIDE,
        });
      },
    }),
    defineTool({
      name: "openseek_theme_set",
      title: "Set theme",
      description:
        "Restyle OpenSeek itself, only when the user asks. With `theme`, publish it as `themeId` (same id updates it) and switch this server's web app and this machine's desktop app to it, not remote desktop apps. Without `theme`, switch to a built-in or published `themeId`. `appearance` sets light, dark, or system mode. Live full-access or default caller thread only.",
      parameters: Schema.Struct({
        themeId: Schema.optionalKey(EnvironmentThemeId),
        theme: Schema.optionalKey(EnvironmentThemeFile),
        appearance: Schema.optionalKey(Appearance),
      }),
      annotations: hints({}),
      capability: "orchestration",
      handler: async ({ themeId, theme, appearance }, caller) => {
        if (themeId === undefined && (theme !== undefined || appearance === undefined))
          throw new McpToolError("Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.");
        requireEnvironmentWriter(deps.caller, caller);
        if (theme !== undefined)
          throw new McpToolError(
            "OpenSeek cannot publish custom themes yet. Set a built-in `themeId` without `theme`.",
          );
        if (themeId !== undefined && !(MOBILE_THEME_IDS as ReadonlyArray<string>).includes(themeId))
          throw new McpToolError(
            `Theme "${themeId}" is not a built-in or published theme. Known: ${MOBILE_THEME_IDS.join(", ")}.`,
          );
        if (!deps.setThemeDefaults)
          throw new McpToolError("This OpenSeek server cannot change its default theme yet.");
        // Timestamps make clients apply a set again when its value did not change. The stock theme
        // is an empty default with a set time, which clients adopt as stock.
        const setAt = new Date().toISOString();
        await deps.setThemeDefaults({
          ...(themeId === undefined
            ? {}
            : { defaultTheme: themeId === MOBILE_DEFAULT_THEME_ID ? "" : themeId, defaultThemeSetAt: setAt }),
          ...(appearance === undefined ? {} : { defaultAppearance: appearance, defaultAppearanceSetAt: setAt }),
        });
        return structured({
          ...(themeId === undefined ? {} : { themeId }),
          ...(appearance === undefined ? {} : { appearance }),
          published: false,
        });
      },
    }),
  ];
}

// --- feedback ---------------------------------------------------------------------------------

// Code points, as upstream's scrubber caps them.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

export const FeedbackInput = Schema.Struct({
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "OpenSeek tool name, `openseek` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({ description: "How many recent turns, counting this one, the problem spans." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export interface FeedbackToolsDeps {
  /** Stores or sends a report; unset, the tool fails as unsupported (OpenSeek has no feedback service). */
  readonly submit?: (input: typeof FeedbackInput.Type, caller: McpCaller) => Promise<Record<string, unknown>>;
}

export function feedbackTools(deps: FeedbackToolsDeps = {}): McpToolDefinition[] {
  return [
    defineTool({
      name: "openseek_feedback",
      title: "Send feedback",
      description:
        "Send feedback to the OpenSeek team: an OpenSeek tool or `openseek` command that misbehaved, a confusing instruction, a missing capability, or anything about OpenSeek the user asks you to send. Not the user's own code. Use your own words; never quote the user's messages, code, files, or names. A report the user asks for opens a card where they approve it and choose whether to include the conversation of the `turns` you set, so call this when asked without asking first, and never paste the conversation into it.",
      parameters: FeedbackInput,
      annotations: hints({ destructive: false }),
      capability: "orchestration",
      handler: async (input, caller) => {
        if (!deps.submit)
          throw new McpToolError(
            "OpenSeek cannot take agent feedback yet. Tell the user what went wrong instead.",
          );
        return structured(await deps.submit(input, caller));
      },
    }),
  ];
}

// --- preview controls -------------------------------------------------------------------------

export interface PreviewControlsDeps {
  /** A thread's preview tabs (PreviewManager.list). */
  readonly list: (threadId: string) => {
    readonly sessions: ReadonlyArray<{ readonly tabId: string } & Record<string, unknown>>;
    readonly serverEpoch: string;
    readonly revision: number;
  };
  /** Closes one tab (PreviewManager.close). */
  readonly close: (input: { threadId: string; tabId: string }) => void;
}

export function previewControlTools(deps: PreviewControlsDeps): McpToolDefinition[] {
  return [
    defineTool({
      name: "openseek_preview_list",
      title: "List preview tabs",
      description:
        "List this thread's preview tabs. Only `runtime:'server'` entries can be automated here. Others are in the user's local desktop app. Never pass a non-server `tabId` to a `preview_*` tool. Tell the user that tab is on their local desktop and this environment cannot reach it.",
      parameters: Schema.Struct({
        cursor: Schema.optional(NonNegativeInt),
        limit: Schema.optional(clampedPositiveInt(50)),
      }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "preview",
      handler: async (input, caller) => {
        const result = deps.list(caller.threadId);
        const start = input.cursor ?? 0;
        const end = start + (input.limit ?? 20);
        return structured({
          ...result,
          sessions: result.sessions.slice(start, end),
          nextCursor: end < result.sessions.length ? end : null,
        });
      },
    }),
    defineTool({
      name: "openseek_preview_close",
      title: "Close preview tab",
      description:
        "Close one preview tab this thread owns. Use it on a tab you opened for your own check when you finish.",
      parameters: Schema.Struct({ tabId: PreviewTabId }),
      annotations: hints({}),
      capability: "preview",
      handler: async (input, caller) => {
        const { sessions } = deps.list(caller.threadId);
        if (!sessions.some((session) => session.tabId === input.tabId))
          throw new McpToolError(`This thread has no preview tab ${input.tabId}. openseek_preview_list shows its tabs.`);
        deps.close({ threadId: caller.threadId, tabId: input.tabId });
        return structured({});
      },
    }),
  ];
}

// --- tool search ------------------------------------------------------------------------------

export const TOOL_SEARCH = "tool_search";
const TOOL_CALL = "tool_call";
const MAX_RESULTS = 10;

export interface ToolSearchDeps {
  /** Every tool this server offers, this one included. */
  readonly tools: () => ReadonlyArray<McpToolDefinition>;
  /** Whether a tool is on for the caller now (the server's capability check). */
  readonly enabled?: (tool: McpToolDefinition, caller: McpCaller) => boolean;
}

const score = (tool: Pick<McpToolDefinition, "name" | "description">, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

/** Upstream's McpToolExposure.search for clients that list every tool: the best matches, by name. */
export function searchTools(
  tools: ReadonlyArray<McpToolDefinition>,
  query: string,
): Array<{ name: string; description: string }> {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  return tools
    .filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL)
    .map((tool) => ({ tool, score: score(tool, terms) }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS)
    .map(({ tool }) => ({ name: tool.name, description: tool.description }));
}

export function toolSearchTools(deps: ToolSearchDeps): McpToolDefinition[] {
  return [
    defineTool({
      name: TOOL_SEARCH,
      title: "Search tools",
      description:
        "Find OpenSeek tools you do not have yet. If tool_call is available, pass it the returned tool's name and your arguments. Otherwise search loads the tools so you can call them by name. Search by name or purpose: threads (openseek_thread_*), projects (openseek_project_*), worktrees, preview_* browser, device_*, html_preview/html_render, schedule_task, pull requests and guides, attachments, request_secret, environment links. Exact names work too.",
      parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
      annotations: hints({ readOnly: true, destructive: false }),
      capability: "orchestration",
      handler: async ({ query }, caller) => {
        const available = deps.tools().filter((tool) => deps.enabled?.(tool, caller) ?? true);
        return structured({ tools: searchTools(available, query) });
      },
    }),
  ];
}
