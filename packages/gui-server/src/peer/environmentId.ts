// This environment's own id, kept beside its data: other environments link to it by this id, so
// it must stay the same across restarts and differ between machines (upstream ServerEnvironment).
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function persistentEnvironmentId(file: string): string {
  if (existsSync(file)) {
    try {
      const stored = (JSON.parse(readFileSync(file, "utf8")) as { environmentId?: unknown }).environmentId;
      if (typeof stored === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
    } catch {
      // Unreadable: a new id, as on first run.
    }
  }
  const environmentId = `openseek-${randomUUID()}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ environmentId }, null, 2)}\n`);
  return environmentId;
}
