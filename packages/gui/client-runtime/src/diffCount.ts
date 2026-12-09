// Adapted from pingdotgg/t3code packages/client-runtime/src/diffCount.ts@962ed9cb (MIT). See NOTICE.
const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}
