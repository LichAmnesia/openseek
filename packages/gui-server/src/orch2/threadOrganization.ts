// Sidebar organization commands — settle, snooze, pin order, manual Active order, tags and
// mark-unread — following upstream's thread reducer. These only move a thread between the
// sidebar's sections; runs are untouched.
import type { Json, ThreadDoc } from "./store.ts";

/** The organization fields a thread keeps beside its core document (all optional on disk). */
export interface ThreadOrganization {
  settledOverride?: "settled" | "active" | null;
  settledAt?: string | null;
  unsettledAt?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  autoSettleDisabledAt?: string | null;
  pinOrderKey?: string | null;
  activeOrderKey?: string | null;
  activeOrderAt?: string | null;
  tags?: string[];
}

export const ORGANIZATION_COMMANDS = new Set([
  "thread.settle",
  "thread.auto-settle",
  "thread.unsettle",
  "thread.snooze",
  "thread.unsnooze",
  "thread.auto-settle.set",
  "thread.pin",
  "thread.unpin",
  "thread.pin.reorder",
  "thread.active.reorder",
  "thread.tag.set",
  "thread.mark-unread",
]);

/** Shell fields for a thread's organization state. */
export function organizationShell(doc: ThreadDoc): Json {
  return {
    settledOverride: doc.settledOverride ?? null,
    settledAt: doc.settledAt ?? null,
    unsettledAt: doc.unsettledAt ?? null,
    snoozedUntil: doc.snoozedUntil ?? null,
    snoozedAt: doc.snoozedAt ?? null,
    autoSettleDisabledAt: doc.autoSettleDisabledAt ?? null,
    pinOrderKey: doc.pinOrderKey ?? null,
    activeOrderKey: doc.activeOrderKey ?? null,
    activeOrderAt: doc.activeOrderAt ?? null,
    tags: doc.tags ?? [],
  };
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
const QUEUED = new Set(["queued"]);

/**
 * Applies one organization command to `doc`. Returns an error message when the command is
 * refused, or whether `updatedAt` should move (upstream keeps it for no-op changes).
 */
export function organize(
  doc: ThreadDoc,
  command: Json,
  now: string,
): { error: string } | { touched: boolean } {
  const at = (value: unknown) => (typeof value === "string" ? value : now);
  switch (command.type) {
    case "thread.auto-settle": {
      if ((doc.settledOverride ?? null) !== null || ms(doc.updatedAt) > ms(String(command.snapshotAt))) {
        return { error: `Thread ${doc.id} changed before automatic settlement.` };
      }
      if (doc.runs.some((run) => QUEUED.has(run.status))) {
        return { error: `Thread ${doc.id} has a queued run that may still start.` };
      }
      return organize(doc, { ...command, type: "thread.settle" }, now);
    }
    case "thread.settle": {
      const wasPinned = doc.pinnedAt != null;
      const alreadySettled = doc.settledOverride === "settled" && doc.settledAt != null && !wasPinned;
      const wasSnoozed = doc.snoozedUntil != null || doc.snoozedAt != null;
      Object.assign(doc, {
        settledOverride: "settled",
        settledAt: alreadySettled ? doc.settledAt : at(command.settledAt),
        unsettledAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        snoozedUntil: null,
        snoozedAt: null,
      });
      return { touched: !alreadySettled || wasSnoozed };
    }
    case "thread.unsettle": {
      const alreadyActive = doc.settledOverride === "active";
      const restore = command.restoreUnsettledAt as string | null | undefined;
      Object.assign(doc, {
        settledOverride: "active",
        settledAt: null,
        unsettledAt: alreadyActive ? (doc.unsettledAt ?? null) : restore === undefined ? now : restore,
      });
      return { touched: !alreadyActive };
    }
    case "thread.snooze": {
      const until = String(command.snoozedUntil);
      if (!(ms(until) > ms(now))) {
        return { error: `Thread ${doc.id} snooze wake time ${until} is not in the future.` };
      }
      if (doc.runs.some((run) => QUEUED.has(run.status))) {
        return { error: `Thread ${doc.id} has a queued run and cannot be snoozed.` };
      }
      Object.assign(doc, { snoozedUntil: until, snoozedAt: now });
      return { touched: true };
    }
    case "thread.unsnooze": {
      const asleep = doc.snoozedUntil != null;
      Object.assign(doc, { snoozedUntil: null, snoozedAt: null });
      return { touched: asleep };
    }
    case "thread.auto-settle.set": {
      const enabled = command.enabled === true;
      const unchanged = enabled === (doc.autoSettleDisabledAt == null);
      doc.autoSettleDisabledAt = enabled ? null : (doc.autoSettleDisabledAt ?? now);
      return { touched: !unchanged };
    }
    case "thread.pin": {
      const alreadyPinned = doc.pinnedAt != null;
      const settled = doc.settledOverride === "settled";
      const promotes = settled || doc.snoozedUntil != null;
      if (!alreadyPinned) {
        doc.pinnedAt = now;
        if (typeof command.orderKey === "string") doc.pinOrderKey = command.orderKey;
      }
      if (settled) Object.assign(doc, { settledOverride: "active", settledAt: null, unsettledAt: now });
      Object.assign(doc, { snoozedUntil: null, snoozedAt: null });
      return { touched: !alreadyPinned || promotes };
    }
    case "thread.unpin": {
      const pinned = doc.pinnedAt != null;
      Object.assign(doc, { pinnedAt: null, pinOrderKey: null });
      return { touched: pinned };
    }
    case "thread.pin.reorder": {
      const unchanged = doc.pinOrderKey === command.orderKey;
      doc.pinOrderKey = String(command.orderKey);
      return { touched: !unchanged };
    }
    case "thread.active.reorder":
      Object.assign(doc, { activeOrderKey: String(command.orderKey), activeOrderAt: now });
      return { touched: false };
    case "thread.tag.set": {
      const tag = String(command.tag);
      const current = doc.tags ?? [];
      doc.tags = command.tagged === true
        ? current.includes(tag) ? current : [...current, tag]
        : current.filter((t) => t !== tag);
      return { touched: false };
    }
    case "thread.mark-unread": {
      const completed = [...doc.runs].reverse().find((run) => run.completedAt)?.completedAt;
      if (!completed) return { error: `Thread ${doc.id} has no completed run to mark unread.` };
      doc.lastVisitedAt = new Date(Date.parse(completed) - 1).toISOString();
      if (doc.snoozedUntil != null && ms(doc.snoozedUntil) <= ms(now)) {
        Object.assign(doc, { snoozedUntil: null, snoozedAt: null });
      }
      return { touched: false };
    }
    default:
      return { error: `${String(command.type)} is not an organization command.` };
  }
}

const DAY_MS = 86_400_000;

/**
 * When an idle thread settles under "auto settle after N days" (upstream's inactivity rule):
 * the time of its last activity, or null while it is not due. Pinned, archived, opted-out,
 * explicitly organized, busy and snoozed threads never settle here.
 */
export function autoSettleAt(doc: ThreadDoc, nowMs: number, afterDays: number | null): string | null {
  if (afterDays === null || doc.deletedAt !== null || doc.archivedAt !== null) return null;
  if ((doc.settledOverride ?? null) !== null || doc.pinnedAt != null || doc.autoSettleDisabledAt != null) {
    return null;
  }
  if (doc.runs.some((run) => ["preparing", "queued", "starting", "running", "waiting"].includes(run.status))) {
    return null;
  }
  if (doc.snoozedUntil != null && ms(doc.snoozedUntil) > nowMs) return null;
  const stamps = doc.runs.flatMap((run) => [run.requestedAt, run.startedAt, run.completedAt]);
  if (doc.snoozedUntil != null) stamps.push(doc.snoozedUntil);
  const activity = Math.max(...stamps.map(ms).filter((n) => !Number.isNaN(n)), ms(doc.createdAt));
  return activity < nowMs - afterDays * DAY_MS ? new Date(activity).toISOString() : null;
}
