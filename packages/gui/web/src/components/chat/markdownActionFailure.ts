// Adapted from pingdotgg/t3code apps/web/src/components/chat/markdownActionFailure.ts@962ed9cb (MIT). See NOTICE.
export type TableCopyFormat = "markdown" | "csv" | "html" | "chat" | "png";

interface MarkdownActionFailureContext {
  readonly operation: string;
  readonly target?: string;
  readonly format?: TableCopyFormat;
  readonly language?: string;
  readonly fenceTitle?: string;
  readonly copyTarget?: string;
}

export function reportMarkdownActionFailure(
  context: MarkdownActionFailureContext,
  cause: unknown,
): void {
  console.error("[chat-markdown] action failed", context, cause);
}
