// A review guide for a pull request: the model reads the diff and returns an ordered tour of
// "stops", each with excerpts, notes and questions. Its JSON is checked field by field and
// anything malformed is dropped rather than failing the guide.

type Json = Record<string, any>;

const MAX_DIFF_CHARS = 60_000;

export function reviewGuidePrompt(title: string, body: string, patch: string): string {
  const diff = patch.length > MAX_DIFF_CHARS ? `${patch.slice(0, MAX_DIFF_CHARS)}\n… (diff truncated)` : patch;
  return [
    "You are guiding a code reviewer through a pull request. Split the change into 2-6 ordered stops,",
    "most important first. Reply with JSON only, no prose and no code fence, shaped as:",
    '{"stops":[{"title":"…","summary":"…","attention":{"kind":"risk|tradeoff|contract|product|accessibility","note":"…"} or null,',
    '"excerpts":[{"path":"file","side":"new|old","start":1,"end":5,"caption":"…"}],',
    '"files":[{"path":"file","note":"…"}],"notes":[{"path":"file","line":3,"title":"…","body":"…"}],"questions":["…"]}]}',
    "Line numbers refer to the new file (side new) or the old file (side old) in the diff.",
    "",
    `Title: ${title}`,
    body.trim() ? `Description:\n${body.trim().slice(0, 4000)}` : "",
    "",
    "Diff:",
    diff,
  ].join("\n");
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const line = (value: unknown) => (Number.isInteger(value) && (value as number) > 0 ? (value as number) : null);
const ATTENTION = new Set(["tradeoff", "contract", "product", "risk", "accessibility"]);

export function parseReviewGuide(raw: string): Json[] | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: Json;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const stops = Array.isArray(parsed.stops) ? parsed.stops : [];
  const out = stops
    .filter((stop: Json) => stop && text(stop.title))
    .map((stop: Json) => ({
      title: text(stop.title),
      summary: text(stop.summary),
      attention:
        stop.attention && ATTENTION.has(stop.attention.kind) && text(stop.attention.note)
          ? { kind: stop.attention.kind, note: text(stop.attention.note) }
          : null,
      excerpts: (Array.isArray(stop.excerpts) ? stop.excerpts : [])
        .map((e: Json) => {
          const s = line(e?.start);
          const f = line(e?.end) ?? s;
          return text(e?.path) && s && f
            ? { path: text(e.path), side: e.side === "old" ? "old" : "new", start: Math.min(s, f), end: Math.max(s, f), caption: text(e.caption) }
            : null;
        })
        .filter(Boolean),
      files: (Array.isArray(stop.files) ? stop.files : [])
        .filter((f: Json) => text(f?.path))
        .map((f: Json) => ({ path: text(f.path), ...(text(f.note) ? { note: text(f.note) } : {}) })),
      notes: (Array.isArray(stop.notes) ? stop.notes : [])
        .filter((n: Json) => text(n?.path) && line(n?.line) && text(n?.title))
        .map((n: Json) => ({ path: text(n.path), line: n.line, title: text(n.title), body: text(n.body) })),
      questions: (Array.isArray(stop.questions) ? stop.questions : []).map(text).filter(Boolean),
    }));
  return out.length > 0 ? out : null;
}
