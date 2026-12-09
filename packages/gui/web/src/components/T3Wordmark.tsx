// Adapted from pingdotgg/t3code apps/web/src/components/T3Wordmark.tsx@962ed9cb (MIT). See NOTICE.
// OpenSeek's mark in place of upstream's T3 wordmark: an open ring and a seek arrow.
import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 40 24" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M12 2a10 10 0 1 0 9.4 13.4l-3.8-1.3A6 6 0 1 1 12 6a5.9 5.9 0 0 1 3.4 1.1l2.3-3.3A9.9 9.9 0 0 0 12 2Z"
        fill="currentColor"
      />
      <path d="M24 5h4l9 7-9 7h-4l9-7-9-7Z" fill="currentColor" />
    </svg>
  );
}
