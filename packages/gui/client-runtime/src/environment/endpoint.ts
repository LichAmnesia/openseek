// Adapted from pingdotgg/t3code packages/client-runtime/src/environment/endpoint.ts@962ed9cb (MIT). See NOTICE.
export * from "@openseek-gui/shared/advertisedEndpoint";

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};
