import type { ProductData, ProductNotification } from "@/contracts/product";

// The reminder title is localised at write time (hunt L1), so the marker
// check accepts the known per-locale titles; the en-GB one is the exact
// string earlier environments already carry.
export const STUDY_GROUP_REMINDER_TITLES = new Set(["Live Session reminder", "直播课提醒"]);
// A moved Start Time's notice (announceReschedule). Only rows linked to their
// Session are shown; older unlinked rows had nowhere to point.
export const STUDY_GROUP_RESCHEDULE_TITLES = new Set(["Live Session rescheduled", "直播课时间已更改"]);

// Notification P0 rows carry their template id; rows written before the
// catalogue route keep the exact per-locale titles. Both count as the strip's
// reminder / rescheduled notices, and neither withdraws a booked or cancelled
// notice.
export function isStudyGroupReminderRow(item: { title: string; templateId?: string }) {
  return item.templateId ? item.templateId === "LIVE_SESSION_REMINDER" : STUDY_GROUP_REMINDER_TITLES.has(item.title);
}

export function isStudyGroupRescheduleRow(item: { title: string; templateId?: string }) {
  return item.templateId ? item.templateId === "LIVE_SESSION_RESCHEDULED" : STUDY_GROUP_RESCHEDULE_TITLES.has(item.title);
}

type ReminderRow = Pick<ProductNotification, "sessionId" | "userId" | "title" | "templateId" | "createdAt"> & {
  planGeneration?: number;
};

export type ReminderWithdrawal = {
  sessionIds: ReadonlyArray<string>; userId?: string; planGenerations?: Record<string, number>;
  sentBefore?: string; move?: { id: string; startsAt: string };
  through?: Readonly<Record<string, string>>;
};

export function reminderPolicy(input: ReminderWithdrawal) {
  const sessionIds = new Set(input.sessionIds.filter(Boolean));
  const sentBefore = input.sentBefore ? Date.parse(input.sentBefore) : null;
  const updateMoves = (data: Pick<ProductData, "studyGroupMoves">) => {
    if (!input.move && !data.studyGroupMoves) return false;
    const moves = data.studyGroupMoves ??= {};
    let changed = false;
    const now = Date.now();
    for (const [id, move] of Object.entries(moves)) {
      if ((!input.through || sessionIds.has(id)) && Date.parse(move.startsAt) <= now) {
        delete moves[id];
        changed = true;
      }
    }
    for (const id of sessionIds) {
      const current = moves[id];
      if (input.move && input.sentBefore) {
        if ((!current || current.movedAt < input.sentBefore) && Date.parse(input.move.startsAt) > now) {
          moves[id] = { ...input.move, movedAt: input.sentBefore };
          changed = true;
        }
      } else if (current && !input.sentBefore) {
        if (!input.userId) {
          delete moves[id];
          changed = true;
        } else if (!current.withdrawnFor?.includes(input.userId) &&
          (!input.through?.[id] || Date.parse(current.movedAt) <= Date.parse(input.through[id]))) {
          (current.withdrawnFor ??= []).push(input.userId);
          changed = true;
        }
      }
    }
    return changed;
  };
  const keep = (item: ReminderRow) => {
    if (!item.sessionId || !sessionIds.has(item.sessionId)) return true;
    // Only the reminder and moved-time notices are withdrawn here; a booked
    // or cancelled notice for the same Session is a different message.
    if (!isStudyGroupReminderRow(item) && !isStudyGroupRescheduleRow(item)) return true;
    if (input.userId && item.userId !== input.userId) return true;
    // A user-scoped withdrawal only owns its captured plan and older rows.
    // Legacy rows and callbacks have generation zero, never the newest plan.
    if (input.userId && (item.planGeneration ?? 0) > (input.planGenerations?.[item.sessionId] ?? 0)) return true;
    const through = input.through?.[item.sessionId];
    if (through && !(Date.parse(item.createdAt) <= Date.parse(through))) return true;
    if (sentBefore !== null && !(Date.parse(item.createdAt) < sentBefore)) return true;
    return false;
  };
  return { sessionIds: [...sessionIds], keep, updateMoves };
}
