// A delegated task as upstream shows it (OrchestrationV2Subagent and the `subagent` turn item,
// @962ed9cb): the child thread lives inside its parent's view (lineage "subagent", so it stays
// out of thread lists), the parent's run carries a subagent card, and the parent's projection
// lists the subagent with its live status and final result for the Lineage panel.
import { isActiveRunStatus, type Json, type OrchStore, type ThreadDoc } from "./store.ts";

export interface SubagentLink {
  readonly parentThreadId: string;
  readonly childThreadId: string;
  readonly taskId: string;
  readonly prompt: string;
  readonly title: string;
  readonly modelSelection: Json;
}

const now = () => new Date().toISOString();

/** The subagent status for the child's latest run. */
function childStatus(child: ThreadDoc | undefined): string {
  const run = child?.runs.at(-1);
  if (!child || child.deletedAt !== null) return "cancelled";
  if (!run) return "pending";
  if (run.status === "queued") return "pending";
  if (run.status === "waiting") return "waiting";
  if (isActiveRunStatus(run.status)) return "running";
  if (run.status === "completed") return "completed";
  if (run.status === "failed") return "failed";
  if (run.status === "interrupted") return "interrupted";
  return "cancelled";
}

function lastAnswer(child: ThreadDoc | undefined): string | null {
  const item = child?.items.findLast((candidate) => candidate.type === "assistant_message");
  return typeof item?.text === "string" && item.text.trim() !== "" ? item.text : null;
}

/** Makes `childThreadId` a subagent of its parent and keeps the parent's record of it current. */
export function linkSubagent(store: OrchStore, link: SubagentLink): () => void {
  const parent = store.threads.get(link.parentThreadId);
  const child = store.threads.get(link.childThreadId);
  if (!parent || !child) return () => {};
  const at = now();
  child.lineage = {
    parentThreadId: parent.id,
    relationshipToParent: "subagent",
    rootThreadId: parent.lineage?.rootThreadId ?? parent.id,
  };
  store.commitThread(child);

  const run = parent.runs.findLast((candidate) => candidate.status !== "queued" && isActiveRunStatus(candidate.status));
  const subagentId = `${parent.id}-subagent-${link.taskId}`;
  const providerInstanceId = String(link.modelSelection.instanceId ?? child.providerInstanceId);
  const driver = providerInstanceId.includes(":") ? providerInstanceId.split(":")[0]! : providerInstanceId;
  const record: Json = {
    id: subagentId,
    threadId: parent.id,
    runId: run?.id ?? null,
    parentNodeId: `${parent.id}-root`,
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: child.id,
    nativeTaskRef: null,
    prompt: link.prompt,
    title: link.title,
    model: typeof link.modelSelection.model === "string" ? link.modelSelection.model : null,
    modelSelection: link.modelSelection,
    status: childStatus(child),
    result: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
  };
  parent.subagents = [...(parent.subagents ?? []), record];
  if (run) {
    parent.items = [
      ...parent.items,
      {
        id: `${subagentId}-item`,
        threadId: parent.id,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: parent.items.length,
        title: link.title,
        startedAt: at,
        updatedAt: at,
        type: "subagent",
        subagentId,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId: child.id,
        prompt: link.prompt,
        result: null,
        status: "running",
        completedAt: null,
      },
    ];
  }
  parent.updatedAt = at;
  store.commitThread(parent);

  const sync = () => {
    const owner = store.threads.get(link.parentThreadId);
    const current = owner?.subagents?.find((candidate) => candidate.id === subagentId);
    if (!owner || !current) return;
    const latest = store.threads.get(link.childThreadId);
    const status = childStatus(latest);
    const settled = !["pending", "running", "waiting"].includes(status);
    const result = settled ? lastAnswer(latest) : null;
    if (current.status === status && current.result === result) return;
    const at = now();
    Object.assign(current, { status, result, updatedAt: at, ...(settled ? { completedAt: at } : {}) });
    const item = owner.items.find((candidate) => candidate.id === `${subagentId}-item`);
    if (item) {
      Object.assign(item, {
        result,
        updatedAt: at,
        ...(settled ? { status: status === "completed" ? "completed" : "failed", completedAt: at } : {}),
      });
    }
    // The store emits inside a commit; write the parent after it.
    queueMicrotask(() => store.commitThread(owner));
  };
  return store.onThread(link.childThreadId, sync);
}
