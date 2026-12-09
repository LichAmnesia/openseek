import { describe, expect, test } from "bun:test";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@openseek-gui/shared/composerContextReferences";

import { providerText } from "../../src/orch2/promptContext.ts";
import { OrchStore, type ThreadDoc } from "../../src/orch2/store.ts";

const thread = (id: string, items: ThreadDoc["items"]): ThreadDoc => ({
  id,
  projectId: "p",
  title: "Side chat",
  providerInstanceId: "openseek",
  modelSelection: { instanceId: "openseek", model: "default" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
  archivedAt: null,
  deletedAt: null,
  pinnedAt: null,
  lastVisitedAt: null,
  runs: [],
  items,
});

describe("providerText", () => {
  test("plain text passes through", () => {
    expect(providerText(new OrchStore(), { text: "hi" })).toBe("hi");
  });

  test("an attached thread's conversation goes into the prompt", () => {
    const store = new OrchStore();
    store.threads.set(
      "side",
      thread("side", [
        { type: "user_message", runId: "r1", text: "Spell alpha backwards" },
        { type: "assistant_message", runId: "r1", text: "ahpla" },
      ]),
    );
    const record = threadContextRecord({ environmentId: "env" as never, threadId: "side" as never }, "Side chat");
    const text = `${formatComposerContextReference(record)} what did it say?`;
    const out = providerText(store, { text, context: { version: 1, records: [record] } });
    expect(out).toContain("[Thread: Side chat; ref=");
    expect(out).toContain("what did it say?");
    expect(out).not.toContain("t3_thread_read");
    expect(out).toContain("Assistant: ahpla");
    expect(out).toContain('<thread_history title="Side chat" threadId="side">');
  });
});
