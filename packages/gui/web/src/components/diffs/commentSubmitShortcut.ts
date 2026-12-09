// Adapted from pingdotgg/t3code apps/web/src/components/diffs/commentSubmitShortcut.ts@962ed9cb (MIT). See NOTICE.
interface CommentSubmitShortcutEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export function isCommentSubmitShortcut(
  event: CommentSubmitShortcutEvent,
  value: string,
  pending: boolean,
  allowEmpty = false,
): boolean {
  return (
    !pending &&
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key === "Enter" &&
    (allowEmpty || value.trim().length > 0)
  );
}
