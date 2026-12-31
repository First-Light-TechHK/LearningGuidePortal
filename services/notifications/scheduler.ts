import { changeSubscriptionBatch, purgeNoticeRows, readNotificationWindow, type SubscriptionBatch } from "@/repositories/notificationSchedulerRows";
import { purgeInteractionEvents } from "./interactions";
import { createNotificationInData, notificationEmailRow, purgeExpiredNotificationRecordsInData, RETENTION_DAYS } from "./core";
import { dispatchPendingNotificationEmails, sendNotificationEmailForUser, type SendEmail } from "./email";
import { editProductData, planDisplayName, planScopeName, readProductData } from "../productStore";
import type { ProductData, ProductPlan, ProductSubscription, ProductUser } from "../productStore";
import { isLocalRenewalSubscription } from "@/contracts/subscription-records";

/**
 * Notification P0 schedulers (design §7).
 *
 * Renewal reminder: an in-process timer (the repository's existing
 * setInterval pattern) plus a stored per-HKT-day run marker; the message
 * itself is idempotent per billing period through its event key, so a second
 * instance or a manual rerun can never send it twice.
 *
 * Live Session reminder stays with the Study Group module's existing T-10
 * dispatch; its email is wrapped by services/emailService.ts and linked to the
 * in-app row there.
 *
 * Send-log clean-up: once per HKT day, deletes records older than 180 days.
 */

export const RENEWAL_REMINDER_DAYS_BEFORE = 5;
export const RENEWAL_REMINDER_D30_DAYS_BEFORE = 30;
export const RENEWAL_REMINDER_HOUR_HKT = 10;
export const NOTIFICATION_JOB_TICK_MS = 60_000;
// The timer runs once a minute. A short catch-up window covers a brief restart
// while preventing a first deployment from sending notices for old history.
export const SUBSCRIPTION_EXPIRY_NOTIFICATION_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Per-process guards: after the first run of a day, ticks never touch storage again. */
let renewalDayRun = "";
let retentionDayRun = "";

const HKT = "Asia/Hong_Kong";
const DAY_MS = 86_400_000;

type HktParts = { year: number; month: number; day: number; hour: number; minute: number };

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: HKT,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function hktParts(value: Date | string | number): HktParts | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(
    formatter.formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

/** The HKT calendar day key, "YYYY-MM-DD". */
export function hktDayKey(value: Date | string | number): string {
  const parts = hktParts(value);
  if (!parts) return "";
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function hktHour(value: Date | string | number): number {
  return hktParts(value)?.hour ?? 0;
}

function dayNumber(key: string): number {
  const [year, month, day] = key.split("-").map(Number);
  if (!year || !month || !day) return Number.NaN;
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/** True on the HKT calendar day exactly `daysBefore` days before the period end. */
export function isRenewalReminderDue(validTo: string, now: Date | string, daysBefore = RENEWAL_REMINDER_DAYS_BEFORE): boolean {
  const end = Date.parse(validTo);
  if (!Number.isFinite(end)) return false;
  const endDay = dayNumber(hktDayKey(new Date(end)));
  const today = dayNumber(hktDayKey(now));
  if (!Number.isFinite(endDay) || !Number.isFinite(today)) return false;
  return endDay - today === daysBefore;
}

/** Auto-renewal on, still active, and not superseded by an upgrade. */
export function renewalReminderEligible(subscription: ProductSubscription): boolean {
  if (isLocalRenewalSubscription(subscription.id)) return false;
  if (subscription.source !== "purchase") return false;
  if (subscription.supersededBy) return false;
  if (subscription.state !== "active") return false;
  if (subscription.cancelAtPeriodEnd) return false;
  return true;
}

export function renewalReminderParams(plan: ProductPlan, subscription: ProductSubscription, user: Pick<ProductUser, "nickname">, data: Pick<SubscriptionBatch, "courses">): Record<string, unknown> {
  return {
    plan_name: planDisplayName(plan),
    scope_name: planScopeName(plan, data),
    renewal_date: subscription.validTo,
    renewal_amount: plan.amountMinor,
    user_name: (user.nickname || "").trim() || "there",
  };
}

export type NotificationJobState = {
  renewalReminderDay?: string;
  renewalReminder30Day?: string;
  retentionDay?: string;
};

const RENEWAL_REMINDER_WINDOWS = [
  { daysBefore: RENEWAL_REMINDER_D30_DAYS_BEFORE, templateId: "SUB_RENEWAL_REMINDER_D30", stateKey: "renewalReminder30Day" },
  { daysBefore: RENEWAL_REMINDER_DAYS_BEFORE, templateId: "SUB_RENEWAL_REMINDER", stateKey: "renewalReminderDay" },
] as const;

function renewalEventKey(subscription: ProductSubscription, templateId: string) {
  return `${subscription.id}:${subscription.validTo}:${templateId}`;
}

type NotificationJobData = Pick<ProductData, "subscriptions"> & { notificationJobState?: NotificationJobState };

export type RenewalReminderSummary = {
  ran: boolean;
  reason?: "before_window" | "already_ran";
  due: number;
  created: number;
  emailsSent: number;
  emailsFailed: number;
  skipped: number;
};

export type SubscriptionExpiryNotificationSummary = {
  ran: boolean;
  eligible: number;
  created: number;
  skipped: number;
};

type RenewalClaim = {
  ran: boolean;
  reason?: "before_window" | "already_ran";
  due: number;
  created: number;
  skipped: number;
  jobs: Array<{ userId: string; notificationId: string; templateId: string; params: Record<string, unknown> }>;
};

/**
 * The daily D-30 and D-5 renewal reminders. Runs on the first scheduler tick
 * at/after 10:00 HKT (a manual run may force another time); each window has its
 * own per-HKT-day marker and billing-period event key. The in-app row is written
 * inside the serialised product transaction; email is sent afterwards.
 */
export async function runRenewalReminderJob(options: {
  now?: Date | string;
  appUrl?: string;
  send?: SendEmail;
  force?: boolean;
} = {}): Promise<RenewalReminderSummary> {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowIso = now.toISOString();
  const day = hktDayKey(now);
  if (!options.force && hktHour(now) < RENEWAL_REMINDER_HOUR_HKT) {
    return { ran: false, reason: "before_window", due: 0, created: 0, emailsSent: 0, emailsFailed: 0, skipped: 0 };
  }
  if (!options.force && renewalDayRun === day) {
    return { ran: false, reason: "already_ran", due: 0, created: 0, emailsSent: 0, emailsFailed: 0, skipped: 0 };
  }
  // Read-only pre-check: a day with nothing due must not open a write transaction.
  // Each HKT day spans the preceding UTC afternoon and the target UTC day.
  const days = RENEWAL_REMINDER_WINDOWS.flatMap(({ daysBefore }) =>
    [daysBefore - 1, daysBefore].map(delta => new Date((dayNumber(day) + delta) * DAY_MS).toISOString().slice(0, 10)));
  const snapshot = await readNotificationWindow(days) ?? await readProductData();
  const snapshotState = (snapshot as NotificationJobData).notificationJobState || {};
  // A deployment after today's D-5 run must still be able to send the newly
  // introduced D-30 window, without replaying the already-claimed D-5 window.
  const snapshotWindows = RENEWAL_REMINDER_WINDOWS.filter((window) => options.force || snapshotState[window.stateKey] !== day);
  if (!snapshot.subscriptions.some((subscription) => renewalReminderEligible(subscription) && snapshotWindows.some((window) => isRenewalReminderDue(subscription.validTo, now, window.daysBefore)))) {
    renewalDayRun = day;
    return { ran: true, due: 0, created: 0, emailsSent: 0, emailsFailed: 0, skipped: 0 };
  }

  const claimRenewals = (data: SubscriptionBatch): RenewalClaim => {
    const state = (data.notificationJobState ||= {});
    const windows = RENEWAL_REMINDER_WINDOWS.filter((window) => options.force || state[window.stateKey] !== day);
    if (windows.length === 0) {
      return { ran: false, reason: "already_ran", due: 0, created: 0, skipped: 0, jobs: [] };
    }
    let due = 0;
    let skipped = 0;
    const jobs: RenewalClaim["jobs"] = [];
    for (const subscription of data.subscriptions) {
      if (!renewalReminderEligible(subscription)) continue;
      for (const window of windows) {
        if (!isRenewalReminderDue(subscription.validTo, now, window.daysBefore)) continue;
        due += 1;
        const user = data.users.find((item) => item.id === subscription.userId);
        if (!user || user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) {
          skipped += 1;
          continue;
        }
        const plan = data.plans.find((item) => item.id === subscription.planId);
        if (!plan) {
          skipped += 1;
          continue;
        }
        const params = renewalReminderParams(plan, subscription, user, data);
        const result = createNotificationInData(data, {
          userId: user.id,
          templateId: window.templateId,
          eventKey: renewalEventKey(subscription, window.templateId),
          params,
          related: subscription.id,
          now: nowIso,
        });
        if (!result.created) {
          skipped += 1;
          continue;
        }
        // Claim the email now: the dispatcher skips the row while this job sends it.
        notificationEmailRow(result.notification).emailClaimedAt = nowIso;
        jobs.push({ userId: user.id, notificationId: result.notification.id, templateId: window.templateId, params });
      }
    }
    for (const window of windows) state[window.stateKey] = day;
    return { ran: true, due, created: jobs.length, skipped, jobs };
  };
  const claim = await changeSubscriptionBatch(days, undefined, subscription =>
    renewalReminderEligible(subscription) ? RENEWAL_REMINDER_WINDOWS
      .filter(window => isRenewalReminderDue(subscription.validTo, now, window.daysBefore))
      .map(window => renewalEventKey(subscription, window.templateId)) : [], claimRenewals)
    ?? await editProductData(claimRenewals);

  if (!claim.ran) {
    if (claim.reason === "already_ran") renewalDayRun = day;
    return { ran: false, reason: claim.reason, due: 0, created: 0, emailsSent: 0, emailsFailed: 0, skipped: 0 };
  }
  renewalDayRun = day;

  let emailsSent = 0;
  let emailsFailed = 0;
  for (const job of claim.jobs) {
    const result = await sendNotificationEmailForUser({
      userId: job.userId,
      templateId: job.templateId,
      params: job.params,
      claim: { notificationId: job.notificationId, claimedAt: nowIso },
      now: nowIso,
      appUrl: options.appUrl,
      send: options.send,
    });
    if (result.ok) emailsSent += 1;
    else emailsFailed += 1;
  }
  return { ran: true, due: claim.due, created: claim.created, emailsSent, emailsFailed, skipped: claim.skipped };
}

/**
 * Notifications for subscriptions which have ended by cancellation or have
 * exhausted their payment grace period. This job deliberately only emits the
 * learner notice; billing state, access and Stripe cancellation remain owned
 * by the subscription lifecycle/webhook paths.
 *
 * A learner read may already have changed the local state to `expired`, so
 * retain the cancellation/grace markers as the evidence for a missed notice.
 * The event key is stable across job retries and Stripe webhook races.
 */
export function subscriptionExpiryDate(subscription: ProductSubscription): string | null {
  if (subscription.source !== "purchase") return null;
  if (subscription.supersededBy) return null;
  const canceled = subscription.cancelAtPeriodEnd || subscription.state === "cancel_at_period_end";
  const graceEnded = subscription.state === "grace" || Boolean(subscription.graceEndsAt);
  if (!canceled && !graceEnded) return null;
  return graceEnded ? subscription.graceEndsAt || subscription.validTo : subscription.validTo;
}

export function subscriptionExpiryNotificationEligible(subscription: ProductSubscription, now: Date | string | number): boolean {
  const expiry = subscriptionExpiryDate(subscription);
  const expiryTime = expiry ? Date.parse(expiry) : Number.NaN;
  const currentTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return Number.isFinite(expiryTime) && Number.isFinite(currentTime)
    && expiryTime <= currentTime
    && currentTime - expiryTime <= SUBSCRIPTION_EXPIRY_NOTIFICATION_LOOKBACK_MS;
}

const expirySeparator = ":SUB_EXPIRED:";

function subscriptionExpiryEventKey(subscription: ProductSubscription, expiredAt: string): string {
  return subscription.id + expirySeparator + expiredAt;
}

function hasSubscriptionExpiryEvent(data: Pick<ProductData, "notifications" | "notificationLog">, subscription: ProductSubscription, expiredAt: string): boolean {
  const eventKey = subscriptionExpiryEventKey(subscription, expiredAt);
  return data.notifications.some((item) => item.userId === subscription.userId && item.eventKey === eventKey && !item.isTest)
    || (data.notificationLog || []).some((item) => item.userId === subscription.userId && item.eventKey === eventKey && !item.isTest);
}

export async function runSubscriptionExpiryNotificationJob(options: { now?: Date | string } = {}): Promise<SubscriptionExpiryNotificationSummary> {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowIso = now.toISOString();
  const days = [new Date(now.getTime() - SUBSCRIPTION_EXPIRY_NOTIFICATION_LOOKBACK_MS).toISOString().slice(0, 10), nowIso.slice(0, 10)];
  const snapshot = await readNotificationWindow(days, expirySeparator) ?? await readProductData();
  if (!snapshot.subscriptions.some((subscription) => {
    if (!subscriptionExpiryNotificationEligible(subscription, now)) return false;
    // A covered query already checked the learner and both event ledgers.
    if (!("users" in snapshot)) return true;
    const user = snapshot.users.find((item) => item.id === subscription.userId);
    return Boolean(user && user.status === "active" && !user.deactivatedAt && !user.mergedIntoUserId
      && !hasSubscriptionExpiryEvent(snapshot, subscription, subscriptionExpiryDate(subscription)!));
  })) {
    return { ran: true, eligible: 0, created: 0, skipped: 0 };
  }

  const createNotices = (data: SubscriptionBatch): SubscriptionExpiryNotificationSummary => {
    let eligible = 0;
    let created = 0;
    let skipped = 0;
    for (const subscription of data.subscriptions) {
      if (!subscriptionExpiryNotificationEligible(subscription, now)) continue;
      const expiredAt = subscriptionExpiryDate(subscription)!;
      if (hasSubscriptionExpiryEvent(data, subscription, expiredAt)) {
        skipped += 1;
        continue;
      }
      eligible += 1;
      const user = data.users.find((item) => item.id === subscription.userId);
      if (!user || user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) {
        skipped += 1;
        continue;
      }
      const plan = data.plans.find((item) => item.id === subscription.planId);
      const result = createNotificationInData(data, {
        userId: user.id,
        templateId: "SUB_EXPIRED",
        eventKey: subscriptionExpiryEventKey(subscription, expiredAt),
        params: { plan_name: plan ? planDisplayName(plan) : "subscription", expired_date: expiredAt },
        related: subscription.id,
        now: nowIso,
      });
      if (result.created) created += 1;
      else skipped += 1;
    }
    return { ran: true, eligible, created, skipped };
  };
  return await changeSubscriptionBatch(days, expirySeparator, subscription =>
    subscriptionExpiryNotificationEligible(subscription, now)
      ? [subscriptionExpiryEventKey(subscription, subscriptionExpiryDate(subscription)!)] : [], createNotices)
    ?? editProductData(createNotices);
}

export type RetentionSummary = {
  ran: boolean;
  reason?: "already_ran";
  notifications: number;
  logs: number;
};

/** Delete notification and log rows older than 180 days, once per HKT day. */
export async function runNotificationRetentionJob(options: { now?: Date | string; force?: boolean } = {}): Promise<RetentionSummary> {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const day = hktDayKey(now);
  if (!options.force && retentionDayRun === day) {
    return { ran: false, reason: "already_ran", notifications: 0, logs: 0 };
  }
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
  const fast = await purgeNoticeRows(day, cutoff, options.force);
  const result: RetentionSummary = fast ?? await editProductData((data): RetentionSummary => {
    const state = ((data as NotificationJobData).notificationJobState ||= {});
    if (!options.force && state.retentionDay === day) {
      return { ran: false, reason: "already_ran", notifications: 0, logs: 0 };
    }
    const purged = purgeExpiredNotificationRecordsInData(data, now);
    state.retentionDay = day;
    return { ran: true, ...purged };
  });
  await purgeInteractionEvents(now);
  if (result.ran || result.reason === "already_ran") retentionDayRun = day;
  return result;
}

export type NotificationJobsSummary = {
  renewal: RenewalReminderSummary;
  emails: Awaited<ReturnType<typeof dispatchPendingNotificationEmails>>;
  expiry: SubscriptionExpiryNotificationSummary;
  retention: RetentionSummary;
};

/** One scheduler tick, also exposed to the internal operations route. */
export async function runNotificationJobsOnce(options: {
  now?: Date | string;
  appUrl?: string;
  send?: SendEmail;
  force?: boolean;
  shutdown?: AbortSignal;
} = {}): Promise<NotificationJobsSummary> {
  const renewal = await runRenewalReminderJob(options);
  options.shutdown?.throwIfAborted();
  const expiry = await runSubscriptionExpiryNotificationJob({ now: options.now });
  options.shutdown?.throwIfAborted();
  const emails = await dispatchPendingNotificationEmails({ scope: "other", now: options.now, appUrl: options.appUrl, send: options.send });
  options.shutdown?.throwIfAborted();
  const retention = await runNotificationRetentionJob({ now: options.now, force: options.force });
  return { renewal, emails, expiry, retention };
}

type SchedulerHolder = typeof globalThis & {
  __lgNotificationSchedulerTimer?: ReturnType<typeof setInterval>;
  __lgNotificationSchedulerRunning?: Promise<void>;
  __lgNotificationShutdown?: AbortController;
};

/**
 * Start the in-process timer once per process. The first tick is delayed by one
 * interval; a slow tick (SMTP is bounded at 20 s per recipient) never overlaps
 * the next one; failures are logged as a redacted type line and the timer keeps
 * going. Unref'd so it never keeps a process alive.
 */
export function startNotificationScheduler(): void {
  const holder = globalThis as SchedulerHolder;
  if (holder.__lgNotificationSchedulerTimer) return;
  const shutdown = new AbortController();
  holder.__lgNotificationShutdown = shutdown;
  const timer = setInterval(() => {
    if (holder.__lgNotificationSchedulerRunning) return;
    holder.__lgNotificationSchedulerRunning = runNotificationJobsOnce({ shutdown: shutdown.signal })
      .then((result) => {
        if (result.renewal.created > 0 || result.emails.attempted > 0 || result.expiry.created > 0 || result.retention.ran) {
          console.info(JSON.stringify({
            type: "notifications.jobs",
            renewal: { created: result.renewal.created, sent: result.renewal.emailsSent, failed: result.renewal.emailsFailed },
            expiry: { created: result.expiry.created },
            emailDispatch: result.emails,
            retention: { notifications: result.retention.notifications, logs: result.retention.logs },
          }));
        }
      })
      .catch(() => { if (!shutdown.signal.aborted) console.info(JSON.stringify({ type: "notifications.jobs_failed" })); })
      .finally(() => { holder.__lgNotificationSchedulerRunning = undefined; });
  }, NOTIFICATION_JOB_TICK_MS);
  timer.unref?.();
  holder.__lgNotificationSchedulerTimer = timer;
}

export function stopNotificationScheduler(): Promise<void> | undefined {
  const holder = globalThis as SchedulerHolder;
  if (holder.__lgNotificationSchedulerTimer) {
    clearInterval(holder.__lgNotificationSchedulerTimer);
    holder.__lgNotificationShutdown?.abort();
    holder.__lgNotificationShutdown = undefined;
    holder.__lgNotificationSchedulerTimer = undefined;
  }
  // Stop new stages now. Keep the pool open for the current stage, including
  // the claim receipt after SMTP. The launcher's original deadline still wins.
  return holder.__lgNotificationSchedulerRunning;
}
