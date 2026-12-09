// Adapted from pingdotgg/t3code apps/web/src/browser/webUrl.ts@962ed9cb (MIT). See NOTICE.
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
