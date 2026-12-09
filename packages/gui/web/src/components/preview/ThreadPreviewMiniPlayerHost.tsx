// Adapted from pingdotgg/t3code apps/web/src/components/preview/ThreadPreviewMiniPlayerHost.tsx@962ed9cb (MIT). See NOTICE.
import type { ScopedThreadRef } from "@openseek-gui/contracts";
import { lazy, Suspense } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";

const loadThreadPreviewMiniPlayer = () =>
  import("./ThreadPreviewMiniPlayer").then((module) => ({
    default: module.ThreadPreviewMiniPlayer,
  }));

const LazyThreadPreviewMiniPlayer = lazy(() => trackRequiredChunkLoad(loadThreadPreviewMiniPlayer));

export function preloadThreadPreviewMiniPlayer(): void {
  preloadChunk(loadThreadPreviewMiniPlayer);
}

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
}

export function ThreadPreviewMiniPlayerHost({ threadRef, miniPlayer }: Props) {
  return (
    <Suspense fallback={null}>
      <LazyThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
    </Suspense>
  );
}
