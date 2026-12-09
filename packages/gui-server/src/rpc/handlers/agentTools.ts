// tools.list: what an openseek agent loads in a thread or project: the MCP servers from
// ~/.openseek/mcp.json and <project>/.openseek/mcp.json, and the skills on openseek's skill path.
// Secrets never leave: a server is summarized by its command or URL, with token-like arguments masked.
import { loadMcpConfig } from "@openseek/mcp";
import { loadSkills } from "@openseek/skill";

import {
  AgentToolsListError,
  mcpServerTransportSummary,
  ProviderMcpSignInError,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@openseek-gui/contracts";
import { applyThreadToolOverrides } from "@openseek-gui/shared/agentTools";
import { resolveProjectSettings } from "@openseek-gui/shared/projectSettings";

import type { PlainHandlers } from "../server.ts";

const NAME = /^[a-z][a-z0-9_-]*$/;
const SECRETISH = /(token|secret|key|password|bearer|auth)/i;

export interface AgentToolsOptions {
  /** The folder a thread works in, or a project's root. */
  cwdFor: (input: { threadId?: string; projectId?: string }) => string | null;
  /** The provider instance whose agents load these. */
  instanceId: string;
  home?: string;
  /**
   * The GUI's settings (Settings → Tools): their MCP servers go to every native agent, and are
   * listed first. With a thread, the thread's project is looked up for its overrides.
   */
  settings?: () => ServerSettings;
  threadFor?: (threadId: string) => { projectId: string; toolOverrides?: ThreadToolOverrides } | null;
}

/** Settings' MCP servers as a thread or project sees them, after upstream's listAgentTools. */
function settingsMcpServers(
  settings: ServerSettings,
  projectId: string | null,
  overrides?: ThreadToolOverrides,
): Array<{ name: string; summary: string; definedBy: "settings" | "project"; settingsEnabled: boolean; enabled: boolean }> {
  const project = resolveProjectSettings(settings, projectId as never).settings;
  const effective = applyThreadToolOverrides(project, overrides);
  const own = projectId === null ? undefined : settings.projectSettingsOverrides[projectId as never]?.mcpServers;
  return Object.entries(project.mcpServers)
    .map(([name, server]) => ({
      name,
      summary: mcpServerTransportSummary(server.transport),
      definedBy:
        own !== undefined && Object.hasOwn(own, name) && own[name]!.transport !== undefined
          ? ("project" as const)
          : ("settings" as const),
      settingsEnabled: server.enabled,
      enabled: effective.mcpServers[name]!.enabled,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** A command line or URL with anything that looks like a credential masked. */
export function summarize(server: { command?: string; args?: string[]; url?: string }): string {
  if (server.url) {
    try {
      const url = new URL(server.url);
      for (const key of [...url.searchParams.keys()]) {
        if (SECRETISH.test(key)) url.searchParams.set(key, "•••");
      }
      url.username = "";
      url.password = "";
      return url.toString();
    } catch {
      return server.url;
    }
  }
  const args = (server.args ?? []).map((arg, index, all) => {
    if (/=/.test(arg) && SECRETISH.test(arg.split("=")[0]!)) return `${arg.split("=")[0]}=•••`;
    if (index > 0 && SECRETISH.test(all[index - 1]!) && all[index - 1]!.startsWith("-")) return "•••";
    return arg;
  });
  return [server.command ?? "", ...args].join(" ").trim();
}

export function agentToolsHandlers(options: AgentToolsOptions): PlainHandlers {
  const signInUnsupported = (payload: unknown): never => {
    const server = String((payload as { server?: unknown }).server ?? "");
    throw new ProviderMcpSignInError({
      server,
      detail: "OpenSeek doesn't hold MCP sign-ins yet; sign in through the agent's own CLI.",
    });
  };
  return {
    // The Labs MCP gateway (sign-ins held for the agents) is off: servers are listed so Settings
    // shows them, each marked as the gateway not serving it.
    "mcpGateway.servers": async () => {
      const home = options.home;
      const servers = loadMcpConfig({ ...(home ? { home } : {}), includeDisabled: true })
        .filter((server) => NAME.test(server.name) && server.name.length <= 48)
        .map((server) => ({
          name: server.name,
          summary: summarize(server),
          unavailable:
            server.disabled === true ? ("turned-off" as const) : server.url ? ("labs-off" as const) : ("runs-locally" as const),
          signIn: server.url ? ("unreachable" as const) : ("no-sign-in" as const),
        }));
      return { enabled: false, servers };
    },
    "mcpGateway.serverIcons": async () => ({ icons: {} }),
    "mcpGateway.signIn.start": async (payload) => signInUnsupported(payload),
    "mcpGateway.signIn.complete": async (payload) => signInUnsupported(payload),
    "mcpGateway.signOut": async (payload) => signInUnsupported(payload),
    "tools.list": async (payload) => {
      const input = payload as { threadId?: string; projectId?: string };
      const cwd = options.cwdFor(input);
      if (cwd === null && (input.threadId || input.projectId)) {
        throw new AgentToolsListError({ message: "That thread or project was not found." });
      }
      const home = options.home;
      const all = loadMcpConfig({ ...(cwd ? { workspace: cwd } : {}), ...(home ? { home } : {}), includeDisabled: true });
      const fromProject = new Set(
        cwd
          ? loadMcpConfig({ workspace: cwd, home: "/nonexistent-openseek-home", includeDisabled: true }).map((s) => s.name)
          : [],
      );
      const thread = input.threadId ? (options.threadFor?.(input.threadId) ?? null) : null;
      const projectId = input.projectId ?? thread?.projectId ?? null;
      const fromSettings = options.settings
        ? settingsMcpServers(options.settings(), projectId, thread?.toolOverrides)
        : [];
      const listed = new Set(fromSettings.map((server) => server.name));
      const mcpServers = all
        .filter((server) => NAME.test(server.name) && server.name.length <= 48 && !listed.has(server.name))
        .map((server) => ({
          name: server.name,
          summary: summarize(server),
          definedBy: fromProject.has(server.name) ? ("project" as const) : ("settings" as const),
          settingsEnabled: server.disabled !== true,
          enabled: server.disabled !== true,
        }));
      const { skills } = loadSkills({ ...(cwd ? { cwd } : { cwd: "/nonexistent-openseek-cwd" }), ...(home ? { home } : {}) });
      return {
        mcpServers: [...fromSettings, ...mcpServers],
        skills: skills.map((skill) => ({
          name: String(skill.frontmatter.name ?? skill.name),
          ...(skill.description ? { description: skill.description } : {}),
          providers: [options.instanceId],
          settingsEnabled: true,
          enabled: true,
        })),
      };
    },
  };
}
