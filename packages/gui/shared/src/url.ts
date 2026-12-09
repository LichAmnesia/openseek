// Adapted from pingdotgg/t3code packages/shared/src/url.ts@962ed9cb (MIT). See NOTICE.
// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}
