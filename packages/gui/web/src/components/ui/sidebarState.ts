// Adapted from pingdotgg/t3code apps/web/src/components/ui/sidebarState.ts@962ed9cb (MIT). See NOTICE.
export type ResponsiveSidebarState = "expanded" | "collapsed";

export function resolveSidebarState(input: {
  isMobile: boolean;
  open: boolean;
  openMobile: boolean;
}): ResponsiveSidebarState {
  return (input.isMobile ? input.openMobile : input.open) ? "expanded" : "collapsed";
}
