// Thread titles from the text generation model: one after a thread's first message, and again
// when the user asks (`thread.metadata.update` with `regenerateTitle`). Upstream runs this through
// the chosen provider's CLI; OpenSeek asks its own default model, which is local and cheap.
import { buildThreadTitlePrompt } from "@openseek-gui/provider-core/server/textGenerationPrompts";
import { formatThreadTitleContext } from "@openseek-gui/provider-core/server/threadTitleContext";
import { sanitizeThreadTitle } from "@openseek-gui/provider-core/server/textGenerationUtils";

/** One plain completion; null when the model gives nothing. */
export type CompleteText = (prompt: string, signal: AbortSignal) => Promise<string | null>;

export interface TitleRequest {
  /** The first message (initial), or the thread's messages (regenerate). */
  readonly message: string;
  readonly projectTitle?: string;
  readonly previousTitle?: string;
  readonly instructions?: string;
}

const TITLE_TIMEOUT_MS = 30_000;

export function threadTitleContext(messages: ReadonlyArray<{ role: "user" | "assistant"; text: string }>): string {
  return formatThreadTitleContext(messages.map((message) => ({ ...message, attachments: [] })) as never).message;
}

/** The generated title, or null when the model gave none worth using. */
export async function generateThreadTitle(complete: CompleteText, request: TitleRequest): Promise<string | null> {
  const { prompt } = buildThreadTitlePrompt({
    message: request.message,
    ...(request.projectTitle ? { projectTitle: request.projectTitle } : {}),
    ...(request.previousTitle !== undefined ? { previousTitle: request.previousTitle } : {}),
    ...(request.instructions?.trim() ? { instructions: request.instructions } : {}),
  });
  const raw = await complete(
    `${prompt}\n\nReply with only the JSON object, for example {"title": "...", "needsRefinement": false}.`,
    AbortSignal.timeout(TITLE_TIMEOUT_MS),
  );
  if (raw === null) return null;
  // Reasoning models may wrap the answer; take the JSON object if there is one.
  const json = /\{[\s\S]*\}/.exec(raw)?.[0] ?? raw;
  const title = sanitizeThreadTitle(json);
  return title === "New thread" ? null : title;
}
