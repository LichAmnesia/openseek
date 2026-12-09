// `agentSessions.scan` / `agentSessions.import`: the welcome page's "bring your Claude Code and
// Codex history" step. Imported threads resume the agent's own session on the next message.
import { createHash } from "node:crypto";
import { basename } from "node:path";

import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
} from "@openseek-gui/contracts";

import type { PlainHandlers } from "../rpc/server.ts";
import {
  type AgentHomes,
  type AgentSessionThread,
  recentThreads,
  scanAgentSessions,
} from "./agentSessions.ts";
import { NATIVE_INSTANCES } from "./nativeRunner.ts";
import type { Json, OrchStore, RunDoc, ThreadDoc } from "./store.ts";

/** The thread an agent session imports to: stable, so a second import finds it. */
export function importedThreadId(thread: Pick<AgentSessionThread, "source" | "sessionId">): string {
  const digest = createHash("sha256").update(`${thread.source}\u0000${thread.sessionId}`).digest("hex");
  return `thread-import-${digest.slice(0, 24)}`;
}

export function importedThreadDoc(thread: AgentSessionThread, projectId: string, at: string): ThreadDoc {
  const id = importedThreadId(thread);
  const instanceId = thread.source;
  const provider = NATIVE_INSTANCES[instanceId]?.provider ?? instanceId;
  const runs: RunDoc[] = [];
  const items: Json[] = [];
  let run: RunDoc | null = null;
  thread.messages.forEach((message, index) => {
    const messageId = `${id}-message-${index}`;
    if (message.role === "user" || run === null) {
      run = {
        id: `run-${messageId}`,
        threadId: id,
        ordinal: runs.length + 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: thread.model ?? "default" },
        userMessageId: messageId,
        status: "completed",
        requestedAt: message.createdAt,
        startedAt: message.createdAt,
        completedAt: message.createdAt,
      };
      runs.push(run);
    } else {
      run.completedAt = message.createdAt;
    }
    items.push({
      id: messageId,
      threadId: id,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: items.length,
      title: null,
      startedAt: message.createdAt,
      updatedAt: message.createdAt,
      type: message.role === "user" ? "user_message" : "assistant_message",
      messageId,
      text: message.text,
      ...(message.role === "user"
        ? { attachments: [], inputIntent: "turn_start", createdBy: "user", creationSource: "server" }
        : { streaming: false }),
      status: "completed",
      completedAt: message.createdAt,
    });
  });
  return {
    id,
    projectId,
    title: thread.title,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: thread.model ?? "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "server",
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    lastVisitedAt: at,
    runs,
    items,
    // The next message resumes this session in the agent's CLI.
    wire: { native: { provider, session: thread.sessionId } },
  };
}

export function agentSessionHandlers(store: OrchStore, homes: () => AgentHomes): PlainHandlers {
  const projectAt = (path: string) =>
    [...store.projects.values()].find((project) => project.deletedAt === null && project.workspaceRoot === path);
  return {
    "agentSessions.scan": async () => {
      const scanned = await scanAgentSessions(homes());
      const imported = new Set(store.threads.keys());
      return {
        scannedAt: new Date().toISOString(),
        candidates: scanned.map((project) => {
          const existing = projectAt(project.path);
          const threads = existing ? recentThreads(project) : [];
          return {
            path: project.path,
            title: basename(project.path) || project.path,
            ...(existing ? { projectId: existing.id } : {}),
            sources: project.sources,
            threadCount: project.threadCount,
            lastActiveAt: new Date(project.lastActiveAtMs).toISOString(),
            alreadyImported:
              existing !== undefined && threads.every((thread) => imported.has(importedThreadId(thread))),
          };
        }),
      };
    },
    "agentSessions.import": async (input: { projectId: string; expectedWorkspaceRoot?: string }) => {
      const project = store.projects.get(input.projectId);
      if (!project || project.deletedAt !== null) {
        throw new AgentSessionImportProjectNotFoundError({ projectId: input.projectId as never });
      }
      if (input.expectedWorkspaceRoot !== undefined && input.expectedWorkspaceRoot !== project.workspaceRoot) {
        throw new AgentSessionImportProjectChangedError({ projectId: input.projectId as never });
      }
      const scanned = (await scanAgentSessions(homes())).find((entry) => entry.path === project.workspaceRoot);
      let importedCount = 0;
      let skippedCount = 0;
      const at = new Date().toISOString();
      for (const thread of scanned ? recentThreads(scanned) : []) {
        if (store.threads.has(importedThreadId(thread))) {
          skippedCount += 1;
          continue;
        }
        const doc = importedThreadDoc(thread, project.id, at);
        store.threads.set(doc.id, doc);
        store.commitThread(doc);
        importedCount += 1;
      }
      return { importedCount, skippedCount };
    },
  };
}
