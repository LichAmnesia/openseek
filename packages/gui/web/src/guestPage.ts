// Adapted from pingdotgg/t3code apps/web/src/guestPage.ts@962ed9cb (MIT). See NOTICE.
/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";

export function isGuestPage(): boolean {
  return window.location.pathname === GUEST_PAGE_PATH;
}
