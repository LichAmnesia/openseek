// Adapted from pingdotgg/t3code apps/web/src/localEnvironment.ts@962ed9cb (MIT). See NOTICE.
export function isLocalEnvironmentDisabled(): boolean {
  return (
    typeof window !== "undefined" && window.desktopBridge?.getLocalEnvironmentEnabled() === false
  );
}
