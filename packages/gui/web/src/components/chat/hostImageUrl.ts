// Adapted from pingdotgg/t3code apps/web/src/components/chat/hostImageUrl.ts@962ed9cb (MIT). See NOTICE.
import { createContext } from "react";

/**
 * Where markdown loads an image file on the host by its absolute path, when the page has no
 * environment to ask. The guest page sets it to its own route.
 */
export const HostImageUrlContext = createContext<((path: string) => string) | null>(null);
