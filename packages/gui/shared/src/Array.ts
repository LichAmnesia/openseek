// Adapted from pingdotgg/t3code packages/shared/src/Array.ts@962ed9cb (MIT). See NOTICE.
export function copySorted<T>(
  values: ReadonlyArray<T>,
  compareFn?: (left: T, right: T) => number,
): T[] {
  return [...values].sort(compareFn);
}
