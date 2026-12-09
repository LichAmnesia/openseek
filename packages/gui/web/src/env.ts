// Adapted from pingdotgg/t3code apps/web/src/env.ts@962ed9cb (MIT). See NOTICE.
// Preload installs desktopBridge before web code runs, so module-load detection is reliable.
export const isElectron = typeof window !== "undefined" && window.desktopBridge !== undefined;
