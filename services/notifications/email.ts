import { claimMailRows, completeMailClaim, mayHavePendingEmail, postgresStudyGroupReminders, readLegacyReminderMove, readMailDelivery, readReminderFacts, type MailDelivery, type MailQueue, type MailRecipient } from "@/repositories/notificationEmailRows";
import { MissingNotificationDataError, renderTemplate, UnknownTemplateVariableError } from "./render";
import { canSendEmail, EMAIL_FIELDS, hasOptionalEmail, NOTIFICATION_TEMPLATES, notificationTemplate } from "./templates";
import { buildNotificationEmail } from "./emailLayout";
import { clearPendingEmail, notificationEmailRow, type NotificationEmailState } from "./core";
import { EmailDeliveryError, emailDeliveryConfigured, sendRenderedEmail } from "../emailService";
import { editProductData, readProductData } from "../productStore";
import path from "node:path";
import { STARTING_SOON_MS } from "@/modules/group-study/domain";
import { createStudyGroupRepository } from "@/modules/group-study/repository";
import type { ProductNotification } from "@/contracts/product";
import { systemRoot } from "../fileStore";
import { query } from "../persistence/db";
import { isManagedEnvironment, publicAppOrigin } from "../runtimeConfig";
import type { ProductData } from "../productStore";
import type { NotificationLanguage, NotificationTemplate } from "./types";

/**
 * Notification P0 email channel (design §6).
 *
 * P0 emails are rendered from the operator's stored template in the
 * learner's language with the frozen variable values, wrapped in the one fixed
 * layout, and sent without creating a send-log entry.
 */

export const EMAIL_TEMPLATE_IDS = NOTIFICATION_TEMPLATES.filter(item => item.channels.includes("email")).map(item => item.id);
export type EmailTemplateId = (typeof EMAIL_TEMPLATE_IDS)[number];

export function isEmailTemplateId(value: string | null | undefined): value is EmailTemplateId {
  return Boolean(value) && (EMAIL_TEMPLATE_IDS as readonly string[]).includes(value as string);
}

export type SendEmail = (input: { to: string; subject: string; text: string; html: string }) => Promise<{ messageId?: string | null }>;

const defaultSend: SendEmail = (input) => sendRenderedEmail(input);

export function emailAppUrl(override?: string | null): string {
  const configured = (override || process.env.NEXT_PUBLIC_APP_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");
  try {
    return publicAppOrigin().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function absoluteLink(link: string | null, appUrl: string): string | null {
  const value = (link || "").trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (!appUrl) return value;
  return `${appUrl}${value.startsWith("/") ? "" : "/"}${value}`;
}

function footerReason(templateId: string, language: NotificationLanguage): string {
  if (templateId === "LIVE_SESSION_REMINDER") {
    return language === "zh"
      ? "你收到此邮件是因为你预约了 Learning Guide 直播课。"
      : "You're receiving this email because you booked a Learning Guide Live Session.";
  }
  return language === "zh"
    ? "你收到此邮件是因为你拥有 Learning Guide 订阅。"
    : "You're receiving this email because you have a Learning Guide subscription.";
}

export type RenderedEmail = {
  templateId: string;
  language: NotificationLanguage;
  subject: string;
  text: string;
  html: string;
  link: string | null;
};

/**
 * Render one P0 email from a template. `template` may be the stored (operator
 * edited) row; without it the shipped catalogue default is used.
 */
export function renderNotificationEmail(input: {
  templateId: string;
  locale: string;
  params: Record<string, unknown>;
  template?: NotificationTemplate;
  now?: string | Date;
  appUrl?: string;
}): RenderedEmail {
  const template = input.template || notificationTemplate(input.templateId);
  if (!template.channels.includes("email")) {
    throw new Error(`${template.id} does not send email.`);
  }
  const appUrl = emailAppUrl(input.appUrl);
  const params = { ...input.params, app_url: appUrl };
  const rendered = renderTemplate(template, {
    locale: input.locale,
    channel: "email",
    params,
    now: input.now,
  });
  if (!rendered.subject?.trim() || !rendered.emailBody?.trim()) {
    throw new MissingNotificationDataError(["email subject", "email body"]);
  }
  const link = absoluteLink(rendered.link, appUrl);
  const built = buildNotificationEmail({
    language: rendered.language,
    subject: rendered.subject,
    body: rendered.emailBody,
    buttonText: rendered.emailButtonText,
    buttonUrl: link,
    footerReason: footerReason(template.id, rendered.language),
    appUrl,
  });
  return {
    templateId: template.id,
    language: rendered.language,
    subject: rendered.subject,
    text: built.text,
    html: built.html,
    link,
  };
}

export type SendNotificationEmailResult =
  | { ok: true; messageId: string | null; language: NotificationLanguage; subject: string }
  | { ok: false; reason: "unknown_user" | "account_unavailable" | "email_missing" | "email_not_verified" | "disabled" | "duplicate" | "missing_data" | "invalid_template" | "email_not_configured" | "provider_error" };

function storedTemplate(data: MailQueue, templateId: string): NotificationTemplate | null {
  return (data.notificationTemplates || []).find((item) => item.id === templateId) || null;
}

function nameFor(user: MailRecipient, language: NotificationLanguage) {
  const nickname = (user.nickname || "").trim();
  if (nickname) return nickname;
  return language === "zh" ? "你" : "there";
}

// Rows processed by older releases still carry frozen params. A historical
// email log, including a failure, already consumed that work.
function hasLegacyEmailResult(data: MailQueue, id: string) {
  return data.notificationLog?.some((entry) => entry.channel === "email" && entry.notificationId === id);
}

// Older success notifications were inbox-only. Params alone do not prove
// the operator had opted in to email when the event occurred.
function validEmailCopy(copy: NotificationEmailState["emailCopy"]) {
  return Boolean(copy?.en && copy.zh && [copy.en, copy.zh].every(fields =>
    typeof fields === "object" && EMAIL_FIELDS.every(key => fields[key] === undefined || typeof fields[key] === "string"))
    && copy.en.subject?.trim() && copy.en.emailBody?.trim());
}

export type SendNotificationEmailInput = {
  userId: string;
  templateId: string;
  params: Record<string, unknown>;
  claim?: { notificationId: string; claimedAt: string };
  now?: string | Date;
  appUrl?: string;
  send?: SendEmail;
  locale?: string;
};

function reminderMoveId(notification: ProductNotification, startsAt: string) {
  if (notification.moveId) return notification.moveId;
  // Deferred reminders written before the move ID was stored as a field.
  const prefix = `live-session-reminder:${notification.sessionId}:${notification.userId}:${startsAt}:move:`;
  return notification.eventKey?.startsWith(prefix) ? notification.eventKey.slice(prefix.length) : undefined;
}

async function reminderDeliveryStatus(notification: ProductNotification, startsAt: unknown,
  rowClaim: SendNotificationEmailInput["claim"]): Promise<"send" | "stale" | "superseded"> {
  const { sessionId, userId, planGeneration } = notification;
  if (!sessionId || typeof startsAt !== "string") return "stale";
  const moveId = reminderMoveId(notification, startsAt);
  const generation = planGeneration ?? 0;
  let move;

  if (postgresStudyGroupReminders()) {
    const view = await readReminderFacts(query, sessionId, userId, Boolean(moveId), rowClaim);
    if (!view) return "stale";
    if (!view.claimCurrent) return "superseded";
    const start = view.startsAt.getTime();
    const now = Date.now();
    if (view.startsAt.toISOString() !== startsAt || view.generation !== generation
      || now >= start || now < start - STARTING_SOON_MS
      || (moveId && view.pendingMoveId && view.pendingMoveId !== moveId)) return "stale";
    if (moveId) {
      const ledger = view.ledger ?? await readLegacyReminderMove(sessionId);
      move = ledger ? ledger.move : (await readProductData()).studyGroupMoves?.[sessionId];
    }
  } else {
    if (isManagedEnvironment()) throw new Error("The file Study Group store is not available in managed environments.");
    const { studyGroupReminderStillValid } = await import("@/modules/group-study/runtime");
    const store = await createStudyGroupRepository(path.join(systemRoot(), "learning_guide", "study-group")).read({ session: sessionId });
    const session = store.sessions.find(item => item.id === sessionId);
    const intent = store.intents.find(item => item.sessionId === sessionId && item.userId === userId);
    const actual = intent && "planGeneration" in intent ? (intent.planGeneration ?? 0) : 0;
    if (!session || session.startsAt !== startsAt || generation !== actual
      || !studyGroupReminderStillValid(store, userId, sessionId)
      || (moveId && session.pendingReschedule && session.pendingReschedule.id !== moveId)) return "stale";
    if (moveId) move = (await readProductData()).studyGroupMoves?.[sessionId];
  }

  // The pending task can be gone because dispatch completed. Validate the
  // stored move even after that, without treating equal start times as equal moves.
  if (moveId && (!move || move.id !== moveId || move.startsAt !== startsAt
    || (!generation && move.withdrawnFor?.includes(userId)))) return "stale";
  // A read from a compatibility store may have crossed the start boundary.
  return Date.now() < Date.parse(startsAt) ? "send" : "stale";
}

/** Only pending jobs have a lease. Immediate sends are deduplicated by the originating event. */
export async function sendNotificationEmailForUser(input: SendNotificationEmailInput): Promise<SendNotificationEmailResult> {
  const { claim } = input;
  const scoped = await readMailDelivery(input.userId, input.templateId, claim?.notificationId);
  const data = scoped ?? await readProductData();
  let staleReminder = false;
  let emailCopy: NotificationEmailState["emailCopy"];
  if (claim) {
    const notification = data.notifications.find((item) => item.id === claim.notificationId);
    if (!notification || notification.withdrawnAt || notification.userId !== input.userId
      || notification.templateId !== input.templateId || notificationEmailRow(notification).emailClaimedAt !== claim.claimedAt
      || hasLegacyEmailResult(data, claim.notificationId)) return { ok: false, reason: "duplicate" };
    if (hasOptionalEmail(input.templateId)) {
      emailCopy = notificationEmailRow(notification).emailCopy;
      if (!validEmailCopy(emailCopy)) return { ok: false, reason: "invalid_template" };
    }
    if (notification.templateId === "LIVE_SESSION_REMINDER") {
      try {
        const status = await reminderDeliveryStatus(notification, input.params.session_time, scoped ? claim : undefined);
        if (status === "superseded") return { ok: false, reason: "duplicate" };
        staleReminder = status === "stale";
      } catch {
        // Leave the frozen row for lease recovery. A failed Study Group read
        // must not stop unrelated notification jobs in this batch.
        return { ok: false, reason: "provider_error" };
      }
      // Only SMTP needs time remaining on the lease. Retiring a stale payload
      // uses a compare-and-set, so it cannot consume a replacement claim.
      if (!staleReminder && Date.now() - Date.parse(claim.claimedAt) > REMINDER_EMAIL_LEASE_MS - 45_000) {
        return { ok: false, reason: "duplicate" };
      }
    }
  }

  let result: SendNotificationEmailResult;
  try {
    result = staleReminder ? { ok: false, reason: "duplicate" } : await deliverEmail(data, input, emailCopy);
  } catch (error) {
    // Keep the lease and frozen variables only for a known pre-DATA failure.
    // On expiry, recheck the schedule and audience before another attempt.
    if (error instanceof EmailDeliveryError && error.failedBeforeData) return { ok: false, reason: "provider_error" };
    throw error;
  }
  // A completed attempt consumes the payload. No outcome, recipient, provider
  // ID or timestamps are needed for deduplication. An interrupted job can
  // still be reclaimed after the lease expires, as can a missing address.
  if (claim && (result.ok || (result.reason !== "unknown_user" && result.reason !== "email_missing"))) {
    if (await completeMailClaim(claim.notificationId, claim.claimedAt)) return result;
    await editProductData((current) => {
      const notification = current.notifications.find((item) => item.id === claim.notificationId);
      if (!notification) return;
      const row = notificationEmailRow(notification);
      if (row.emailClaimedAt !== claim.claimedAt) return;
      clearPendingEmail(row);
    });
  }
  return result;
}

async function deliverEmail(data: MailDelivery, input: SendNotificationEmailInput, emailCopy?: NotificationEmailState["emailCopy"]): Promise<SendNotificationEmailResult> {
  const now = input.now ? new Date(input.now).toISOString() : new Date().toISOString();
  const user = data.users.find((item) => item.id === input.userId);
  if (!user) return { ok: false, reason: "unknown_user" };
  if (!user.email?.trim()) return { ok: false, reason: "email_missing" };
  if (!user.emailVerifiedAt) return { ok: false, reason: "email_not_verified" };
  if (user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) {
    return { ok: false, reason: "account_unavailable" };
  }
  const template = storedTemplate(data, input.templateId);
  if (!template?.channels.includes("email")) return { ok: false, reason: "invalid_template" };
  if (!canSendEmail(template)) return { ok: false, reason: "disabled" };

  const locale = input.locale || user.locale;
  const language: NotificationLanguage = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
  const params = { ...input.params, user_name: nameFor(user, language) };
  let rendered: RenderedEmail;
  try {
    rendered = renderNotificationEmail({
      templateId: template.id,
      locale,
      template: emailCopy ? { ...template, en: emailCopy.en, zh: emailCopy.zh } : template,
      params,
      now,
      appUrl: input.appUrl,
    });
  } catch (error) {
    if (error instanceof MissingNotificationDataError) return { ok: false, reason: "missing_data" };
    if (error instanceof UnknownTemplateVariableError) return { ok: false, reason: "invalid_template" };
    throw error;
  }

  if (!emailDeliveryConfigured()) return { ok: false, reason: "email_not_configured" };
  const send = input.send || defaultSend;
  try {
    const info = await send({ to: user.email, subject: rendered.subject, text: rendered.text, html: rendered.html });
    return { ok: true, messageId: info?.messageId || null, language: rendered.language, subject: rendered.subject };
  } catch (error) {
    if (input.claim && error instanceof EmailDeliveryError && error.failedBeforeData) throw error;
    const notConfigured = error instanceof EmailDeliveryError && error.code === "not_configured";
    return { ok: false, reason: notConfigured ? "email_not_configured" : "provider_error" };
  }
}

export type DispatchEmailSummary = {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
};

const EMAIL_CLAIM_LEASE_MS = 10 * 60_000;
const REMINDER_EMAIL_LEASE_MS = 90_000;
const DISPATCH_WINDOW_DAYS = 7;

/**
 * Deferred email dispatch for subscription events and moved T-10 reminders.
 * The frozen params are the queue:
 * a lease protects work in progress, and completion consumes the params.
 */
export async function dispatchPendingNotificationEmails(options: {
  now?: string | Date;
  appUrl?: string;
  send?: SendEmail;
  limit?: number;
  scope?: "live-reminders" | "other";
} = {}): Promise<DispatchEmailSummary> {
  const now = options.now ? new Date(options.now) : new Date();
  const nowIso = now.toISOString();
  const cutoff = now.getTime() - DISPATCH_WINDOW_DAYS * 86400000;
  const limit = Math.max(1, Math.min(100, options.limit || 25));
  const isCandidate = (data: MailQueue, notification: ProductData["notifications"][number]) => {
    const row = notificationEmailRow(notification);
    if (options.scope && (notification.templateId === "LIVE_SESSION_REMINDER") !== (options.scope === "live-reminders")) return false;
    if (!notification.templateId || !isEmailTemplateId(notification.templateId)) return false;
    if (notification.isTest || notification.withdrawnAt) return false;
    if (!row.params || typeof row.params !== "object") return false;
    if (hasOptionalEmail(notification.templateId) && !validEmailCopy(row.emailCopy)) return false;
    if (!(Date.parse(notification.createdAt) >= cutoff)) return false;
    const template = (data.notificationTemplates || []).find((item) => item.id === notification.templateId);
    if (!template || !canSendEmail(template)) return false;
    if (hasLegacyEmailResult(data, notification.id)) return false;
    // A full ten-minute lease would outlive every interrupted T-10 reminder.
    const lease = notification.templateId === "LIVE_SESSION_REMINDER" ? REMINDER_EMAIL_LEASE_MS : EMAIL_CLAIM_LEASE_MS;
    if (row.emailClaimedAt && now.getTime() - Date.parse(row.emailClaimedAt) < lease) return false;
    return true;
  };
  // Read-only pre-check: the common empty tick must not open a write transaction.
  const empty = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
  if (!await mayHavePendingEmail(options.scope)) return empty;
  const select = (data: MailQueue) => {
    const candidates = data.notifications
      .filter((notification) => isCandidate(data, notification))
      .slice(0, limit)
      .map((notification) => {
        const row = notificationEmailRow(notification);
        row.emailClaimedAt = nowIso;
        return {
          notificationId: notification.id,
          userId: notification.userId,
          templateId: notification.templateId!,
          params: { ...(row.params || {}) },
        };
      });
    return candidates;
  };
  let claimed = await claimMailRows(options.scope, nowIso, select);
  if (!claimed) {
    const snapshot = await readProductData();
    if (!snapshot.notifications.some(notification => isCandidate(snapshot, notification))) return empty;
    claimed = await editProductData(select);
  }

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const job of claimed) {
    const result = await sendNotificationEmailForUser({
      userId: job.userId,
      templateId: job.templateId,
      params: job.params,
      claim: { notificationId: job.notificationId, claimedAt: nowIso },
      now: nowIso,
      appUrl: options.appUrl,
      send: options.send,
    });
    if (result.ok) sent += 1;
    else if (result.reason === "duplicate" || result.reason === "unknown_user" || result.reason === "email_missing") skipped += 1;
    else failed += 1;
  }
  return { attempted: claimed.length, sent, failed, skipped };
}
