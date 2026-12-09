// Adapted from pingdotgg/t3code apps/web/src/lib/threadContextAttachment.ts@962ed9cb (MIT). See NOTICE.
import type { EnvironmentId, OrchestrationV2ThreadTranscript } from "@openseek-gui/contracts";
import { splitsSurrogatePair } from "@openseek-gui/shared/assistantCitations";
import { toKindScopedComposerContextId } from "@openseek-gui/shared/composerContextReferences";
import { threadTranscriptHeader } from "@openseek-gui/shared/threadTranscript";
import * as DateTime from "effect/DateTime";

export function threadContextAttachment(
  environmentId: EnvironmentId,
  transcript: OrchestrationV2ThreadTranscript,
): File {
  const updatedAt = DateTime.formatIso(transcript.updatedAt);
  const name = toKindScopedComposerContextId(
    "thread",
    `${environmentId}:${transcript.threadId}:${updatedAt}`,
  );
  const sanitized = transcript.title.replace(/[^\p{L}\p{M}\p{N}._ -]/gu, "_");
  const title = sanitized.slice(0, splitsSurrogatePair(sanitized, 64) ? 63 : 64) || "Thread";
  return new File(
    [
      threadTranscriptHeader(environmentId, transcript),
      ...transcript.items.map((row) => `${JSON.stringify(row)}\n`),
    ],
    `${title}-${name.slice(-16)}.jsonl`,
    { type: "application/x-ndjson" },
  );
}
