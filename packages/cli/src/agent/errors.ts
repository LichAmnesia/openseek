// Provider error classification (AGENT-RUNTIME.md C11). Retryable errors put
// the run into flags=retrying with backoff instead of failing the worker —
// a vLLM restart must not leave a pile of failed runs behind.

export type ErrorKind = "rate_limit" | "provider" | "network" | "timeout" | "auth" | "other";

export interface Classified {
  kind: ErrorKind;
  retryable: boolean;
  message: string;
}

export const BACKOFF_MS: readonly number[] = [20_000, 60_000, 120_000];

function statusOf(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const o = err as Record<string, unknown>;
  for (const k of ["statusCode", "status"]) {
    const v = o[k];
    if (typeof v === "number") return v;
  }
  const cause = o.cause;
  if (cause && typeof cause === "object" && cause !== err) return statusOf(cause);
  return undefined;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const tail = cause instanceof Error && cause.message !== err.message ? ` (${cause.message})` : "";
    return `${err.message}${tail}`;
  }
  return typeof err === "string" ? err : JSON.stringify(err);
}

const NETWORK_RE =
  /ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket|fetch failed|network|Unable to connect|connection (?:closed|refused|reset)/i;
const TIMEOUT_RE = /ETIMEDOUT|timed? ?out|timeout/i;

export function classifyError(err: unknown): Classified {
  const message = messageOf(err).slice(0, 500);
  const status = statusOf(err);
  if (status === 401 || status === 403) return { kind: "auth", retryable: false, message };
  if (status === 429) return { kind: "rate_limit", retryable: true, message };
  if (status !== undefined && status >= 500) return { kind: "provider", retryable: true, message };
  if (status === 408) return { kind: "timeout", retryable: true, message };
  if (status !== undefined) return { kind: "other", retryable: false, message };
  if (NETWORK_RE.test(message)) return { kind: "network", retryable: true, message };
  if (TIMEOUT_RE.test(message)) return { kind: "timeout", retryable: true, message };
  return { kind: "other", retryable: false, message };
}
