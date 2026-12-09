// Adapted from pingdotgg/t3code apps/web/src/router.ts@962ed9cb (MIT). See NOTICE.
import { createRouter, RouterHistory } from "@tanstack/react-router";

import { observeNavigationBlockers } from "./lib/navigationBlockers";
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  return createRouter({
    routeTree,
    history: observeNavigationBlockers(history),
    context: {},
    defaultPreload: "intent",
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
