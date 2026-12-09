// Adapted from pingdotgg/t3code apps/web/src/components/clerk/clerkLoadFailure.ts@962ed9cb (MIT). See NOTICE.
import { useClerk } from "@clerk/react";

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
