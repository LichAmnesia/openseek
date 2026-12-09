// Adapted from pingdotgg/t3code apps/web/src/components/files/MermaidFilePreview.tsx@962ed9cb (MIT). See NOTICE.
import { lazy, Suspense } from "react";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const MermaidViewer = lazy(() => import("./MermaidViewer"));

export function MermaidFilePreview(props: { readonly text: string }) {
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <MermaidViewer key={props.text} {...props} />
    </Suspense>
  );
}
