// Adapted from pingdotgg/t3code apps/web/src/components/composerSelection.ts@962ed9cb (MIT). See NOTICE.
export type ComposerSelectionRange = {
  start: number;
  end: number;
};

export function didComposerSelectionChangeVisibly(
  previous: ComposerSelectionRange,
  next: ComposerSelectionRange | null,
): boolean {
  return (
    next !== null &&
    next.start !== next.end &&
    (next.start !== previous.start || next.end !== previous.end)
  );
}
