// `bun packages/gui-server/src/rpc/dev.ts [--port N] [--static-dir DIR]`: the upstream-shaped
// environment on its own, for driving the new web app before the CLI wiring (F09) lands.
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";

import { GitCheckpointer } from "../orch2/checkpoints.ts";
import { Dispatcher } from "../orch2/dispatcher.ts";
import { orch2Handlers } from "../orch2/handlers.ts";
import { externalProviders } from "../orch2/externalProviders.ts";
import { ProviderAuth } from "../orch2/providerAuth.ts";
import { ProviderInstall, pathWithVendorFolders } from "../orch2/providerInstall.ts";
import { ProviderUpdates } from "../orch2/providerUpdates.ts";
import { autoSettleAt } from "../orch2/threadOrganization.ts";
import { NATIVE_INSTANCES, nativeRunner, routedRunner } from "../orch2/nativeRunner.ts";
import { openseekBackend } from "../orch2/openseek.ts";
import { OrchStore, projectRecord, threadShell } from "../orch2/store.ts";
import { providerSetupHandlers } from "./handlers/providerSetup.ts";
import { acpRegistryHandlers } from "./handlers/acpRegistry.ts";
import {
  AcpRegistry,
  registryAgentName,
  registryInstances,
  registryProviderSnapshots,
  writeAgentsFile,
} from "../orch2/acpRegistry.ts";
import { bootHandlers, providerInstances } from "./handlers/boot.ts";
import { filesystemHandlers } from "./handlers/filesystem.ts";
import { TerminalManager, terminalHandlers } from "./handlers/terminal.ts";
import { git, vcsHandlers } from "./handlers/vcs.ts";
import { projectFileHandlers } from "./handlers/projectFiles.ts";
import { miscHandlers } from "./handlers/misc.ts";
import { diagnosticsHandlers } from "./handlers/diagnostics.ts";
import { githubDiscovery, sourceControlHandlers } from "./handlers/sourceControl.ts";
import { createPullRequests, pullRequestDiffRoute, runGhWithInput } from "./handlers/pullRequests.ts";
import { createIssues } from "./handlers/issues.ts";
import { pullRequestThreadHandlers } from "./handlers/pullRequestThreads.ts";
import { workflowHandlers } from "./handlers/workflows.ts";
import { agentToolsHandlers } from "./handlers/agentTools.ts";
import { storageCleanupHandlers } from "./handlers/storageCleanup.ts";
import { createScheduledTasks } from "./handlers/scheduledTasks.ts";
import { AssetRegistry, assetHandlers } from "./handlers/assets.ts";
import { AttachmentStore, attachmentHandlers } from "./handlers/attachments.ts";
import { availableEditors, editorHandlers } from "./handlers/editors.ts";
import { KeybindingsStore } from "./keybindings.ts";
import { reviewHandlers } from "./handlers/review.ts";
import { agentMcpServers } from "../orch2/agentMcpServers.ts";
import { McpApps } from "../orch2/mcpApps.ts";
import { findPreviewBrowser } from "../preview/cdp.ts";
import { MCP_PATH, MCP_SERVER_NAME, McpTokens, mcpServer, type McpCapability, type RpcCall } from "../mcp/server.ts";
import { issueTools } from "../mcp/toolkits/issues.ts";
import { pullRequestTools } from "../mcp/toolkits/pullRequests.ts";
import { orchestratorTools } from "../mcp/toolkits/orchestrator.ts";
import { threadTools } from "../mcp/toolkits/threads.ts";
import { projectTools } from "../mcp/toolkits/project.ts";
import { environmentTools } from "../mcp/toolkits/environment.ts";
import { htmlTools } from "../mcp/toolkits/html.ts";
import { feedbackTools, previewControlTools, themeTools, toolSearchTools } from "../mcp/toolkits/misc.ts";
import type { McpToolDefinition } from "../mcp/server.ts";
import { previewTools } from "../mcp/previewTools.ts";
import { deviceTools } from "../mcp/deviceTools.ts";
import { PreviewManager } from "../preview/previewManager.ts";
import { PREVIEW_STREAM_SOCKET_PATH, previewStreamSocket } from "../preview/previewStream.ts";
import { previewHandlers } from "./handlers/preview.ts";
import { deviceHandlers } from "./handlers/devices.ts";
import { DEVICE_HUB_ROUTE_PREFIX, deviceHubProxy } from "../devices/proxy.ts";
import { DeviceService } from "../devices/service.ts";
import { McpConnectionPool } from "../orch2/mcpClient.ts";
import { mcpAppHandlers } from "./handlers/mcpApps.ts";
import { agentSessionHandlers } from "../orch2/agentSessionHandlers.ts";
import { agentHomes } from "../orch2/agentSessions.ts";
import { generateThreadTitle } from "../orch2/threadTitles.ts";
import { selectionFor, textGeneration } from "../orch2/textGeneration.ts";
import { PromptSuggestions } from "../orch2/promptSuggestions.ts";
import { textGenerators, type TextGeneratorConfig } from "./textGenerators.ts";
import { startUpstreamServer } from "./app.ts";
import type { PlainHandlers } from "./server.ts";
import { AccessStore } from "../auth/access.ts";
import { clientMetadata, directEndpoints } from "../auth/http.ts";
import { mcpOAuth, signingKey } from "../auth/mcpOAuth.ts";
import { persistentEnvironmentId } from "../peer/environmentId.ts";
import { peerLinkHandlers } from "../peer/handlers.ts";
import { environmentLinkTools, PeerForwarding } from "../peer/peerForwarding.ts";
import { PeerLinks } from "../peer/peerLinks.ts";
import { UsageReadError, SecretRequestError as WireSecretRequestError } from "@openseek-gui/contracts";
import { SecretRequestError, SecretRequests } from "../orch2/secretRequests.ts";
import { UserQuestions } from "../orch2/userQuestions.ts";
import { loadManagedPolicy, policyGate } from "../orch2/managedPolicy.ts";
import { UsageService, UsageWindowError } from "../orch2/usageSummary.ts";
import { linkSubagent } from "../orch2/subagents.ts";
import { PeerMcpClient } from "../peer/peerMcpClient.ts";
import { accessHandlers } from "./handlers/access.ts";
import { TAURI_ORIGINS } from "./originGuard.ts";
import { SettingsStore } from "./settings.ts";

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
};
const dbPath = arg("--db") ?? join(homedir(), ".openseek", "gui-v2.sqlite");
mkdirSync(join(dbPath, ".."), { recursive: true });
const info = {
  // Other environments link to this one by its id, so it is kept with the data.
  environmentId: persistentEnvironmentId(join(dbPath, "..", "gui-environment.json")),
  label: "OpenSeek",
  serverVersion: "0.1.14",
  cwd: process.cwd(),
  serverBrowser: findPreviewBrowser() !== null,
  mcpOAuth: true,
};
// An administrator's machine-wide policy, read once; a policy that cannot be enforced stops the server.
const managed = loadManagedPolicy();
const policy = policyGate(managed?.summary);
const store = new OrchStore(dbPath);
const attachments = new AttachmentStore(join(dbPath, "..", "attachments"));
// One set of MCP connections for the default agent's `mcp` tools and MCP apps.
const mcpPool = new McpConnectionPool();
const backend = openseekBackend({
  attachmentPath: (id) => attachments.pathOf(id),
  // `threadMcpServers` is declared below; this only runs once a turn starts.
  mcp: { serversFor: (threadId) => agentServers(threadId), pool: mcpPool },
});
const checkpointer = new GitCheckpointer();
// ACP Registry agents run through the native ACP adapter under a GUI-written agents file.
const acpRegistry = new AcpRegistry();
const acpAgentsFile = join(dbPath, "..", "gui-acp-agents.json");
const registryAgent = (instanceId: string) => {
  const instance = (settings.get().providerInstances as Record<string, { driver?: string; config?: unknown }> | undefined)?.[instanceId];
  if (instance?.driver !== "acpRegistry") return null;
  const command = acpRegistry.commandFor(instance.config);
  if (!command) return null;
  const all = registryInstances(settings.get().providerInstances as never).flatMap((entry) => {
    const c = acpRegistry.commandFor(entry.instance.config);
    return c ? [{ instanceId: entry.instanceId, command: c.command }] : [];
  });
  writeAgentsFile(acpAgentsFile, all);
  return { provider: "acp" as const, agent: registryAgentName(instanceId) };
};
// Turns of an extra Claude/Codex instance (a second account) run its driver's CLI under that account's home.
// `external` is declared below; this only runs once a turn starts.
const extraInstance = (instanceId: string) => {
  const registry = registryAgent(instanceId);
  if (registry) return registry;
  const resolved = external.lookup(instanceId);
  const cli = resolved && resolved.driver !== instanceId ? NATIVE_INSTANCES[resolved.driver] : undefined;
  return cli ? { ...cli, env: resolved!.env } : null;
};
// `settings` is declared below; this only runs once a turn or an app request starts.
const threadMcpServers = (threadId: string) => {
  const thread = store.threads.get(threadId);
  return agentMcpServers(settings.materialized(), thread?.projectId ?? null, thread?.toolOverrides as never);
};
// What a thread's agents get: the user's MCP servers and OpenSeek's own /mcp (browser and devices).
const agentServers = (threadId: string) => {
  const own = builtinMcpServer(threadId);
  return own ? [...threadMcpServers(threadId), own] : threadMcpServers(threadId);
};
const dispatcher = new Dispatcher(store, routedRunner(backend.runner, nativeRunner(
      undefined,
      { ...process.env, OPENSEEK_ACP_AGENTS: acpAgentsFile },
      (id) => attachments.pathOf(id),
      // `settings` is declared below; this only runs once a turn starts.
      (threadId) => agentServers(threadId),
      extraInstance,
    ), extraInstance), checkpointer, (threadId, sent) =>
  attachments.claim(threadId, sent),
);
const settings = new SettingsStore(
  join(dbPath, "..", "gui-settings.json"),
  providerInstances(backend.providers()),
  managed?.document,
);
const driverOf = (instanceId: string) =>
  String((settings.get().providerInstances as Record<string, { driver?: string }> | undefined)?.[instanceId]?.driver ?? instanceId);
dispatcher.setPolicy({
  runtimeModeDenial: policy.runtimeModeDenial,
  clampRuntimeMode: policy.clampRuntimeMode,
  runDenial: (instanceId) => policy.driverDenial(driverOf(instanceId)),
});
// Titles come from OpenSeek's own default model (upstream: the text generation provider's CLI).
const previews = new PreviewManager({ executable: () => findPreviewBrowser(), dataDir: join(dbPath, "..") });
const mcpApps = new McpApps({
  pool: mcpPool,
  serversFor: threadMcpServers,
  itemOf: (threadId, itemId) => store.threads.get(threadId)?.items.find((item) => item.id === itemId) ?? null,
  parentOf: (threadId) => store.threads.get(threadId)?.lineage?.parentThreadId ?? null,
  saveHtml: (threadId, html) => attachments.persistHtml(threadId, html),
  setContext: (threadId, itemId, entry) => {
    const doc = store.threads.get(threadId);
    if (!doc) return;
    const next = { ...doc.mcpAppContext };
    if (entry) next[itemId] = entry;
    else delete next[itemId];
    doc.mcpAppContext = next;
    store.commitThread(doc);
  },
});
dispatcher.setToolResultDecorator((threadId, item) => mcpApps.capture(threadId, item));
// Titles, branch names, commit messages, PR text and review guides go to the writer Settings picks.
const writerGenerators = textGenerators(
  (id) => (settings.materialized().textGenerators as Record<string, TextGeneratorConfig | undefined>)[id],
);
const writers = textGeneration({
  settings: () => settings.get() as Record<string, unknown>,
  generate: (id, model, prompt) => writerGenerators.generate(id, model, prompt),
  openseek: (prompt, signal, model) => backend.complete(prompt, signal, model),
  lookup: (instanceId) => external.lookup(instanceId),
});
const promptSuggestions = new PromptSuggestions({
  enabled: () => (settings.get() as { promptSuggestionsEnabled?: boolean }).promptSuggestionsEnabled === true,
  complete: (prompt, signal) => writers.complete("text", prompt, signal),
  live: (threadId) => {
    const thread = store.threads.get(threadId);
    return thread !== undefined && thread.deletedAt == null;
  },
});
dispatcher.setRunObserver((doc, run, phase) => promptSuggestions.observe(doc, run, phase));
dispatcher.setTitleGenerator((doc, request) =>
  generateThreadTitle((prompt, signal) => writers.complete("text", prompt, signal), {
    ...request,
    ...(store.projects.get(doc.projectId)?.title ? { projectTitle: store.projects.get(doc.projectId)!.title } : {}),
    instructions: (settings.get() as { threadTitleInstructions?: string }).threadTitleInstructions ?? "",
  }),
);
// Settles idle threads under "auto settle after N days", as upstream's settlement sweep does.
setInterval(() => {
  const afterDays = (settings.get() as { sidebarAutoSettleAfterDays?: number | null }).sidebarAutoSettleAfterDays ?? null;
  const nowMs = Date.now();
  for (const thread of store.threads.values()) {
    const settledAt = autoSettleAt(thread, nowMs, afterDays);
    if (settledAt === null) continue;
    void dispatcher
      .dispatch({ type: "thread.settle", commandId: `auto-settle:${thread.id}:${nowMs}`, threadId: thread.id, settledAt } as never)
      .catch(() => {});
  }
}, 60_000).unref();
// CLIs the vendor install scripts put in ~/.local/bin run without a restart.
process.env.PATH = pathWithVendorFolders();
const external = externalProviders(() => settings.get().providerInstances as never);
// A new account's instance (or a changed home or binary) is probed as soon as settings save it.
settings.onChange(() => void external.refreshIfChanged());
const providerAuth = new ProviderAuth({ resolve: external.lookup, onChanged: () => external.refresh() });
const providerInstall = new ProviderInstall({ resolve: external.lookup, onChanged: () => external.refresh() });
// Outdated CLIs get an Update button (the vendor's own updater).
const providerUpdateListeners = new Set<() => void>();
const providerUpdates = new ProviderUpdates({
  lookup: external.lookup,
  refresh: () => external.refresh(),
  changed: () => {
    for (const listener of providerUpdateListeners) listener();
  },
});
if (process.env.OPENSEEK_GUI_NO_UPDATE_CHECK !== "1") providerUpdates.check(["claudeAgent", "codex"]);
const allProviders = () =>
  [
    ...backend.providers(),
    ...external.providers().map((provider) => ({ ...provider, ...providerUpdates.fields(String(provider.instanceId)) })),
    ...registryProviderSnapshots(settings.get().providerInstances as never, acpRegistry),
  ].map((provider) => {
    // A driver the managed policy leaves out shows as unavailable, with the policy's reason.
    const denial = policy.driverDenial(String(provider.driver));
    return denial ? { ...provider, status: "error", availability: "unavailable", unavailableReason: denial, message: denial } : provider;
  });
const terminals = new TerminalManager();
const assets = new AssetRegistry();
const threadCwd = (threadId: string) => {
  const thread = store.threads.get(threadId);
  return thread?.worktreePath ?? (thread ? store.projects.get(thread.projectId)?.workspaceRoot : undefined);
};
const pullRequests = createPullRequests({
  projects: () =>
    [...store.projects.values()]
      .filter((p) => p.deletedAt === null)
      .map((p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot })),
  threads: () => [...store.threads.values()],
  reviewGuide: {
    complete: (prompt, signal) => writers.complete("reviewGuide", prompt, signal),
    get modelSelection() {
      return selectionFor(settings.get() as Record<string, unknown>, "reviewGuide") ?? { instanceId: "openseek", model: "default" };
    },
  },
});
const pullRequestDiff = pullRequestDiffRoute(pullRequests);
const worktreesRoot = arg("--worktrees-dir") ?? join(homedir(), ".openseek", "worktrees");
// Where threads without a project get their folders.
const scratchRoot = arg("--scratch-dir") ?? join(homedir(), ".openseek", "scratch");
const orch2 = orch2Handlers(store, dispatcher, {
  checkpointer,
  scratchRoot,
  projectsRoot: arg("--projects-dir") ?? join(homedir(), ".openseek", "projects"),
  worktreesRoot,
  promptSuggestions,
  branchName: (_cwd, message) =>
    writers.complete(
      "sourceControl",
      `Suggest a short git branch name (lowercase kebab-case, 2-5 words, optional type prefix like fix/ or feat/) for this task. Reply with the name only.\n\n${message.slice(0, 2000)}`,
      AbortSignal.timeout(20_000),
    ),
});
const scheduledTasks = createScheduledTasks({
  file: join(dbPath, "..", "gui-scheduled-tasks.json"),
  launch: (input) =>
    (orch2["orchestration.launchThread"] as (p: unknown, c: unknown) => Promise<{ threadId: string }>)(input, {
      signal: new AbortController().signal,
    }),
  send: async (threadId, text) => {
    await dispatcher.dispatch({
      type: "message.dispatch",
      commandId: crypto.randomUUID(),
      threadId,
      messageId: crypto.randomUUID(),
      text,
      attachments: [],
    } as never);
  },
});
const issues = createIssues({
  projects: () =>
    [...store.projects.values()]
      .filter((p) => p.deletedAt === null)
      .map((p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot })),
});
// The preview browser is a child of this server; it goes when the server does.
process.on("exit", () => {
  for (const pid of previews.browserPids()) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
});
process.on("SIGTERM", () => {
  terminals.closeAll();
  process.exit(0);
});
// The desktop app's sidecar goes when the app goes, also when the app was killed and could not
// stop it (it is then re-parented to launchd).
if (/^openseek-gui-server/.test(basename(process.execPath)) && process.ppid !== 1) {
  setInterval(() => {
    if (process.ppid === 1) process.kill(process.pid, "SIGTERM");
  }, 2_000).unref();
}
// Simulators and emulators through the pinned device hub; off until Settings turns it on.
const devices = new DeviceService({
  toolsDir: process.env.OPENSEEK_DEVICE_TOOLS_DIR ?? join(homedir(), ".openseek", "device-tools"),
  stateDir: join(dbPath, "..", "device"),
  settings: {
    read: () => {
      const wire = settings.get() as Record<string, unknown>;
      return {
        enabled: wire.enableDeviceSupport === true,
        agentAccessEnabled: wire.enableAgentDeviceAccess === true,
        onboardingCompleted: wire.deviceOnboardingCompleted === true,
      };
    },
    write: (patch) => void settings.update({ patch }),
  },
});
// OpenSeek's own MCP server at /mcp: each thread's agents reach it with their own token.
const mcpTokens = new McpTokens();
const capabilityOn = (capability: McpCapability, threadId: string) => {
  const wire = settings.get() as Record<string, unknown>;
  if (capability === "device") return wire.enableDeviceSupport === true && wire.enableAgentDeviceAccess === true;
  if (capability !== "preview") return true;
  const projectId = store.threads.get(threadId)?.projectId;
  const override = projectId ? (wire.projectAgentBrowserAccessOverrides as Record<string, boolean> | undefined)?.[projectId] : undefined;
  return override ?? wire.enableAgentBrowserAccess !== false;
};
const toolkitProjects = () =>
  [...store.projects.values()]
    .filter((project) => project.deletedAt === null)
    .map((project) => ({ id: project.id, title: project.title, workspaceRoot: project.workspaceRoot }));
// callRpc is declared further down; the tools only call it at run time.
const inProcessRpc: RpcCall = (method, payload, signal) => callRpc(method, payload, signal);
const callerModes = (threadId: string) => {
  const thread = store.threads.get(threadId);
  if (!thread || thread.deletedAt !== null) return null;
  return {
    projectId: thread.projectId,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    live: thread.archivedAt === null && (threadShell(thread) as { activeRunId?: unknown }).activeRunId != null,
  };
};
const liveProjects = () => [...store.projects.values()].filter((project) => project.deletedAt === null).map(projectRecord) as Record<string, unknown>[];
// Links to other environments (Settings → Labs), whose /mcp this environment's agents can use.
const peerLinks = new PeerLinks({
  file: join(dbPath, "..", "gui-peer-links.json"),
  enabled: () => (settings.get() as Record<string, unknown>).linkedEnvironmentsEnabled === true,
  self: () => ({ environmentId: info.environmentId, label: info.label }),
});
const peerMcp = new PeerMcpClient({ links: peerLinks, selfLabel: () => info.label });
// Tools that take `environmentId` run in the linked environment it names.
const peerForwarding = new PeerForwarding({
  links: peerLinks,
  mcp: peerMcp,
  environmentId: () => info.environmentId,
  thread: (threadId) => {
    const thread = store.threads.get(threadId);
    return thread && thread.deletedAt === null ? (thread as never) : undefined;
  },
});
// Private secret cards: values stay here, never in the thread (orch2/secretRequests.ts).
const secretRequests = new SecretRequests({ store, filesDir: join(dbPath, "..", "gui-secret-files") });
const usage = new UsageService({
  store,
  settings: () => settings.get() as Record<string, unknown>,
  providers: () => allProviders(),
  home: homedir(),
  ...(process.env.OPENSEEK_GUI_NO_UPDATE_CHECK === "1" ? { fetchRates: async () => null } : {}),
});
// Agents' question cards, answered through runtime-request.respond (orch2/userQuestions.ts).
const userQuestions = new UserQuestions({ store, attachmentPath: (id) => attachments.pathOf(id) });
dispatcher.setUserInput(userQuestions);
const builtinTools: McpToolDefinition[] = [
  ...previewTools({ previews, artifactsDir: join(dbPath, "..", "browser-artifacts") }),
  ...deviceTools({
    devices,
    toolsDir: process.env.OPENSEEK_DEVICE_TOOLS_DIR ?? join(homedir(), ".openseek", "device-tools"),
    stateDir: join(dbPath, "..", "device"),
  }),
  ...orchestratorTools({
    // callRpc is declared further down; the tools only call it at run time.
    rpc: inProcessRpc,
    thread: (threadId) => store.threads.get(threadId),
    threads: () => store.threads.values(),
    project: (projectId) => store.projects.get(projectId),
    onThreadChange: (threadId, listener) => store.onThread(threadId, () => listener()),
    environmentId: info.environmentId,
    linkSubagent: (link) => linkSubagent(store, link),
    secrets: { ask: (threadId, input) => secretRequests.ask(threadId, input as never) as never },
    questions: { ask: (threadId, questions) => userQuestions.ask(threadId, questions) as never },
  }),
  ...threadTools({
    rpc: inProcessRpc,
    store,
    environmentId: info.environmentId,
    // `server` is declared below; this only runs once a tool is called.
    origin: () => `http://127.0.0.1:${server.port}`,
    settings: () => settings.materialized(),
    providers: () => allProviders(),
  }),
  ...pullRequestTools({
    rpc: inProcessRpc,
    thread: (id) => store.threads.get(id),
    projects: toolkitProjects,
    gh: runGhWithInput,
    git,
    // Push hooks below full access: a question card in the agent's running turn.
    ask: async (threadId, question) => {
      const result = await userQuestions.ask(threadId, [{ ...question, id: "push" }]);
      if (result.status !== "answered") return null;
      const answer = result.answers.push;
      return typeof answer === "string" ? answer : Array.isArray(answer) ? String(answer[0] ?? "") : null;
    },
  }),
  ...issueTools({ rpc: inProcessRpc, thread: (id) => store.threads.get(id), projects: toolkitProjects, git }),
  ...projectTools({
    rpc: inProcessRpc,
    listProjects: liveProjects,
    caller: callerModes,
    isScratchProject: (id) => store.projects.get(id)?.workspaceRoot === scratchRoot,
  }),
  ...environmentTools({
    rpc: inProcessRpc,
    caller: callerModes,
    listProjects: liveProjects,
    consumeSecret: (ref) => secretRequests.consume(ref),
  }),
  ...htmlTools({
    caller: callerModes,
    saveHtml: (threadId, html) => attachments.persistHtml(threadId, html),
    browserExecutable: () => findPreviewBrowser(),
    viewerTheme: (threadId) => [...(previews.htmlThemes.get(threadId) ?? [])].at(-1) as never,
    isInternalPath: (path) => path.startsWith(join(dbPath, "..")),
  }),
  ...themeTools({ rpc: inProcessRpc, caller: callerModes }),
  ...feedbackTools(),
  ...previewControlTools({ list: (threadId) => previews.list(threadId) as never, close: (input) => previews.close(input) }),
];
builtinTools.push(...environmentLinkTools(peerForwarding));
builtinTools.push(...toolSearchTools({ tools: () => builtinTools, enabled: (tool, caller) => capabilityOn(tool.capability, caller.threadId) }));
const builtinMcp = mcpServer({
  tokens: mcpTokens,
  tools: builtinTools,
  enabled: (capability, caller) => capabilityOn(capability, caller.threadId),
  version: info.serverVersion,
  // `access` is declared below; this only runs once a request comes in.
  authenticateClient: (token) => access.authenticateMcpClient(token),
  forward: peerForwarding,
});
function builtinMcpServer(threadId: string) {
  return {
    name: MCP_SERVER_NAME,
    transport: {
      type: "http" as const,
      url: `http://127.0.0.1:${server.port}${MCP_PATH}`,
      headers: { Authorization: `Bearer ${mcpTokens.issue(threadId)}` },
    },
  };
}
const hubProxy = deviceHubProxy({ hub: () => devices.endpoint(), screenshot: (id) => devices.screenshot(id) });
process.on("exit", () => devices.stop());
// Pairing links and paired browsers; network access stays off until Settings turns it on.
const access = new AccessStore(join(dbPath, "..", "gui-access.json"));
const remoteDenial = policy.remoteDenial();
if (remoteDenial) access.remoteDenial = remoteDenial;
const oauth = mcpOAuth({
  store: access,
  key: signingKey(join(dbPath, "..", "gui-mcp-oauth-key")),
  linksEnabled: () => (settings.get() as Record<string, unknown>).linkedEnvironmentsEnabled === true,
  clientMetadata,
});
const listenPort = Number(arg("--port") ?? 13780);
// Every RPC method this environment serves; /mcp tools call the same handlers in process.
const rpcHandlers: PlainHandlers = {
  ...bootHandlers(info, allProviders, settings, {
    keybindings: new KeybindingsStore(join(dbPath, "..", "gui-keybindings.json")),
    availableEditors,
    revealInFileManager: process.platform === "darwin",
    scratchWorkspaceRoot: scratchRoot,
    ...(managed ? { managedPolicy: managed.summary } : {}),
    // A registry instance added or removed in settings changes the provider list too.
    network: {
      policy: () => (access.exposure === "network-accessible" ? "remote-reachable" : "loopback-browser"),
      directEndpoints: () => directEndpoints(access.exposure, listenPort),
      onChange: (listener) => access.onChange((event) => event.type === "exposure" && listener()),
    },
    onProvidersChanged: (listener) => {
      const offProbe = external.onChange(listener);
      const offSettings = settings.onChange(() => listener());
      providerUpdateListeners.add(listener);
      return () => {
        offProbe();
        offSettings();
        providerUpdateListeners.delete(listener);
      };
    },
  }),
  ...providerSetupHandlers(providerAuth, providerInstall),
  ...acpRegistryHandlers(acpRegistry, () => void external.refresh()),
  ...mcpAppHandlers(mcpApps),
  ...previewHandlers(previews),
  ...deviceHandlers(devices),
  ...editorHandlers(),
  ...orch2,
  ...scheduledTasks.handlers,
  ...agentSessionHandlers(store, () => agentHomes()),
  ...storageCleanupHandlers({
    worktreesRoot,
    rules: () => (settings.get() as { storageCleanup?: Record<string, unknown> }).storageCleanup ?? {},
    threads: () =>
      [...store.threads.values()].map((t) => ({
        ...t,
        workspaceRoot: store.projects.get(t.projectId)?.workspaceRoot ?? null,
      })),
  }),
  ...agentToolsHandlers({
    instanceId: "openseek",
    settings: () => settings.get() as never,
    threadFor: (threadId) => {
      const thread = store.threads.get(threadId);
      return thread ? { projectId: thread.projectId, toolOverrides: thread.toolOverrides as never } : null;
    },
    cwdFor: ({ threadId, projectId }) =>
      threadId
        ? (threadCwd(threadId) ?? null)
        : projectId
          ? (store.projects.get(projectId)?.workspaceRoot ?? null)
          : process.cwd(),
  }),
  ...filesystemHandlers(),
  ...terminalHandlers(terminals),
  ...vcsHandlers({
    stackedActions: {
      commitMessage: (_cwd, stat) =>
        writers
          .complete(
            "sourceControl",
            `Write a git commit subject line (imperative, under 72 characters, no quotes, no trailing period) for these staged changes. Reply with the subject only.\n\n${stat}`,
            AbortSignal.timeout(20_000),
          )
          .then((text) => text?.split("\n")[0]?.replace(/^["'`]|["'`]$/g, "").trim() || null),
      pullRequest: (_cwd, context) =>
        writers
          .complete(
            "sourceControl",
            `Write a GitHub pull request for this branch. First line: the title (under 72 characters, no quotes). Then a blank line, then a short markdown body: what changed and why, as a few bullets. Reply with nothing else.\n\n${context}`,
            AbortSignal.timeout(30_000),
          )
          .then((text) => parsePullRequestText(text)),
    },
  }),
  ...projectFileHandlers(),
  ...reviewHandlers(),
  ...miscHandlers(allProviders, async () => [await githubDiscovery()]),
  "server.refreshProviders": async () => {
    await external.refresh();
    return { providers: allProviders() };
  },
  // Usage: OpenSeek's own runs, and Claude/Codex transcripts once the user allows reading them.
  "server.getUsageSummary": async (input: unknown) => {
    try {
      return await usage.summary(input as never);
    } catch (cause) {
      if (cause instanceof UsageWindowError) throw new UsageReadError({ reason: "invalidWindow", detail: cause.message });
      throw new UsageReadError({ reason: "scanFailed", detail: cause instanceof Error ? cause.message : String(cause) });
    }
  },
  "server.refreshUsageRates": async () => usage.refreshRates(),
  "server.updateProvider": async (input: unknown) => {
    const { provider, instanceId } = input as { provider: string; instanceId?: string };
    await providerUpdates.update(instanceId ?? provider);
    return { providers: allProviders() };
  },
  ...sourceControlHandlers(),
  ...pullRequests.handlers,
  ...issues.handlers,
  ...pullRequestThreadHandlers({ worktreesRoot }),
  ...workflowHandlers({ directory: arg("--workflows-dir") ?? join(homedir(), ".openseek", "workflows") }),
  ...peerLinkHandlers({ links: peerLinks, mcp: peerMcp }),
  "secrets.answerRequest": async (input: unknown) => {
    try {
      secretRequests.answer(input as never);
      return undefined;
    } catch (cause) {
      if (cause instanceof SecretRequestError) throw new WireSecretRequestError({ reason: cause.reason });
      throw cause;
    }
  },
  ...diagnosticsHandlers({ dbPath, dataDir: join(dbPath, "..") }),
  ...assetHandlers({ registry: assets, threadCwd, attachmentPath: (id) => attachments.pathOf(id) }),
  ...attachmentHandlers(attachments),
  ...accessHandlers(access),
};
/** Calls one RPC method in process, as a client's request would. */
const callRpc = async <T = unknown>(method: string, payload: unknown, signal: AbortSignal = AbortSignal.timeout(120_000)): Promise<T> => {
  const handler = rpcHandlers[method];
  if (!handler) throw new Error(`No RPC method ${method}`);
  return (await (handler as (payload: unknown, context: { signal: AbortSignal }) => Promise<unknown>)(payload, { signal })) as T;
};
// Only this server stamps a linked environment's origin on work (upstream linkOrigin): a client's
// own launch or thread.create never carries one.
const withoutLinkOrigin = (payload: unknown) => {
  if (payload === null || typeof payload !== "object" || !("linkOrigin" in payload)) return payload;
  const { linkOrigin: _dropped, ...rest } = payload as Record<string, unknown>;
  return rest;
};
const clientRpcHandlers: PlainHandlers = {
  ...rpcHandlers,
  "orchestration.launchThread": (payload, context) => rpcHandlers["orchestration.launchThread"]!(withoutLinkOrigin(payload) as never, context),
  "orchestration.dispatchCommand": (payload, context) =>
    rpcHandlers["orchestration.dispatchCommand"]!(withoutLinkOrigin(payload) as never, context),
};
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: listenPort,
  access: { store: access, oauth: oauth.route },
  info,
  sockets: {
    [PREVIEW_STREAM_SOCKET_PATH]: previewStreamSocket(previews) as never,
    [`${DEVICE_HUB_ROUTE_PREFIX}/`]: hubProxy.socket,
  },
  // Extra cross-origin callers, comma separated (a web dev server on another port, say).
  allowedOrigins: [
    ...TAURI_ORIGINS,
    ...(process.env.OPENSEEK_GUI_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
  ],
  handlers: clientRpcHandlers,
  routes: async (request, pathname) =>
    (await builtinMcp.route(request, pathname)) ??
    (await hubProxy.route(request, pathname)) ??
    assets.serve(pathname, request) ??
    (await attachments.receive(request, pathname)) ??
    (await pullRequestDiff(request, pathname)),
  ...(arg("--static-dir") ? { staticDir: arg("--static-dir") } : {}),
});
// Start-up leaves garbage (config parsing, migrations, the first snapshot) that the collector
// keeps around while the server idles; one full collection once things settle returns it.
setTimeout(() => Bun.gc(true), 15_000).unref();
console.log(`openseek environment on http://${server.hostname === "0.0.0.0" ? "127.0.0.1" : server.hostname}:${server.port}${access.exposure === "network-accessible" ? " (network access on)" : ""}`);

/** Splits a writer's reply into a PR title (first line) and body (the rest). */
function parsePullRequestText(text: string | null): { title: string; body: string } | null {
  if (!text) return null;
  const [first = "", ...rest] = text.trim().split("\n");
  const title = first.replace(/^#+\s*/, "").replace(/^(title:\s*)/i, "").replace(/^["'`]|["'`]$/g, "").trim();
  return title ? { title, body: rest.join("\n").trim() } : null;
}
