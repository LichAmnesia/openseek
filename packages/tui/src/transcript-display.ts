// Pure transcript visibility rules for /thinking, /details and /timestamps.

import type { TranscriptDisplay, TranscriptMessage } from "./types.ts";

export const DEFAULT_DISPLAY: TranscriptDisplay = { thinking: true, details: true, timestamps: false };

export function visibleRows(rows: TranscriptMessage[], display: TranscriptDisplay): TranscriptMessage[] {
  if (display.thinking && display.details) return rows;
  return rows.filter((row) => {
    if (row.kind === "assistant-thinking") return display.thinking;
    if (row.kind === "tool-call" || row.kind === "tool-result") return display.details;
    return true;
  });
}

/** `14:03:27` for rows worth a timestamp; null for the rest. */
export function rowTimestamp(row: TranscriptMessage, display: TranscriptDisplay): string | null {
  if (!display.timestamps || row.ts === undefined) return null;
  if (row.kind !== "user" && row.kind !== "assistant-text") return null;
  return new Date(row.ts).toLocaleTimeString("en-GB", { hour12: false });
}

/** Stamp rows that lack `ts`. Rows only ever join at the tail, so stop at the first stamped one. */
export function stampRows(rows: TranscriptMessage[], now: number = Date.now()): TranscriptMessage[] {
  let out = rows;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || row.ts !== undefined) break;
    if (out === rows) out = rows.slice();
    out[i] = { ...row, ts: now };
  }
  return out;
}

/** Renderable id of a transcript row, for scrollChildIntoView. */
export function rowElementId(rowId: string): string {
  return `transcript-row-${rowId}`;
}
