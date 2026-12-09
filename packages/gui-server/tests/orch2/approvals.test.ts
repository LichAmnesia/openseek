import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { GitCheckpointer } from "../../src/orch2/checkpoints.ts";
import { type ApprovalDecision, Dispatcher, type TurnRunner } from "../../src/orch2/dispatcher.ts";
import { orch2Handlers } from "../../src/orch2/handlers.ts";
import { permissionsFor } from "../../src/orch2/nativeRunner.ts";
import { OrchStore } from "../../src/orch2/store.ts";
import { startUpstreamServer } from "../../src/rpc/app.ts";
import { bootHandlers } from "../../src/rpc/handlers/boot.ts";
import { rpc } from "../rpc/harness.ts";

const dir = mkdtempSync(join(tmpdir(), "orch2-approvals-"));
const info = { environmentId: "env-approvals", label: "T", serverVersion: "0.1.14", cwd: dir };
const decisions: ApprovalDecision[] = [];
const runner: TurnRunner = {
  async run(request) {
    decisions.push(await request.requestApproval!({ kind: "command", prompt: "rm -rf build", reason: "Clean" }));
    request.onText("done");
    return { status: "completed" };
  },
};
const store = new OrchStore();
const checkpointer = new GitCheckpointer();
const dispatcher = new Dispatcher(store, runner, checkpointer);
const server = startUpstreamServer({
  host: "127.0.0.1",
  port: 0,
  info,
  handlers: {
    ...bootHandlers(info),
    ...orch2Handlers(store, dispatcher, {
      scratchRoot: join(dir, "scratch"),
      projectsRoot: join(dir, "projects"),
      checkpointer,
      worktreesRoot: join(dir, "worktrees"),
    }),
  },
});
const call = rpc(server.port!);
afterAll(() => server.stop(true));

let n = 0;
const id = (prefix: string) => `${prefix}-${++n}`;
const dispatch = (command: Record<string, unknown>) =>
  call.value((c) => c("orchestration.dispatchCommand", { commandId: id("cmd"), ...command } as never));
const projection = (threadId: string): Promise<any> =>
  call.value((c) => c("orchestration.getThreadProjection", { threadId } as never));
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await check()); i += 1) await new Promise((r) => setTimeout(r, 20));
};

async function startThread(): Promise<string> {
  const projectId = id("project");
  await call.value((c) =>
    c("projects.mutate", { type: "project.create", commandId: id("cmd"), projectId, title: "Demo", workspaceRoot: dir } as never),
  );
  const threadId = id("thread");
  await dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    threadId,
    projectId,
    title: "T",
    modelSelection: { instanceId: "claudeAgent", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  await dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    threadId,
    messageId: id("msg"),
    text: "clean up",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  });
  return threadId;
}

describe("approvals", () => {
  test("a run waits on the approval card until the user answers", async () => {
    const threadId = await startThread();
    await until(async () => (await projection(threadId)).runtimeRequests.length > 0);
    let p = await projection(threadId);
    const request = p.runtimeRequests[0];
    expect(request).toMatchObject({ kind: "command", status: "pending" });
    expect(p.turnItems.find((i: any) => i.type === "approval_request")).toMatchObject({
      requestId: request.id,
      prompt: "rm -rf build",
      reason: "Clean",
    });
    const [shell]: any = await call.value((c) =>
      c("orchestration.subscribeShell", {}).pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from)),
    );
    expect(shell.snapshot.threads.find((t: any) => t.id === threadId).pendingRuntimeRequest.id).toBe(request.id);

    await dispatch({ type: "runtime-request.respond", threadId, requestId: request.id, decision: "accept" });
    await dispatcher.idle();
    p = await projection(threadId);
    expect(p.runtimeRequests[0]).toMatchObject({ status: "resolved", decision: "accept" });
    expect(p.runs[0].status).toBe("completed");
    expect(decisions.at(-1)).toBe("accept");

    const again: any = await dispatch({ type: "runtime-request.respond", threadId, requestId: request.id, decision: "accept" }).catch((e) => e);
    expect(again._tag).toBe("OrchestrationV2DispatchCommandError");
  });

  test("an unanswered approval counts as declined, and stopping the run cancels it", async () => {
    dispatcher.approvalTimeoutMs = 50;
    const late = await startThread();
    await dispatcher.idle();
    expect(decisions.at(-1)).toBe("decline");
    expect((await projection(late)).runtimeRequests[0].status).toBe("expired");

    dispatcher.approvalTimeoutMs = 60_000;
    const stopped = await startThread();
    await until(async () => (await projection(stopped)).runtimeRequests.length > 0);
    await dispatch({ type: "thread.stop", threadId: stopped });
    await dispatcher.idle();
    expect(decisions.at(-1)).toBe("cancel");
    expect((await projection(stopped)).runtimeRequests[0].status).toBe("cancelled");
  });

  test("runtime modes choose the agents' permissions", () => {
    const ask = async () => "accept" as const;
    expect(permissionsFor("full-access", ask)).toEqual({ policy: { sandbox: "off" } });
    expect(permissionsFor("auto", ask)).toEqual({ policy: {} });
    expect(permissionsFor("auto-accept-edits", ask).approvals?.ask).toBe("commands");
    expect(permissionsFor("approval-required", ask).approvals?.ask).toBe("all");
    expect(permissionsFor("approval-required", undefined)).toEqual({ policy: {} });
  });
});
