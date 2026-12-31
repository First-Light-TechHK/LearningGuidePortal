import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import nodemailer from "nodemailer";
import { purchaseCourse, verifiedUser } from "./helpers/my-learning";

/**
 * Notification P0 Phase 2 (design §6/§7): the three transactional emails,
 * their fixed HTML layout, delivery without email logs, the daily renewal
 * reminder, the deferred email dispatcher, the T-10 Live Session email
 * wrapper and the 180-day clean-up job.
 */

const originalCwd = process.cwd();
const originalStorageBackend = process.env.STORAGE_BACKEND;
const originalEnvironment = { ...process.env };
let isolatedCwd: string;
let store: typeof import("../../services/productStore");
let notifications: typeof import("../../services/notifications/service");
let email: typeof import("../../services/notifications/email");
let scheduler: typeof import("../../services/notifications/scheduler");
let emailService: typeof import("../../services/emailService");

const APP_URL = "https://learningguide.test";

type Mail = { to: string; subject: string; text: string; html?: string };
let mails: Mail[] = [];
let transportMode: "ok" | "fail" = "ok";
let originalCreateTransport: typeof nodemailer.createTransport;

before(async () => {
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-notification-email-"));
  process.chdir(isolatedCwd);
  process.env.STORAGE_BACKEND = "local";
  process.env.NEXT_PUBLIC_APP_URL = APP_URL;
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_USER = "sender@example.test";
  process.env.SMTP_PASS = "test-only";
  process.env.SMTP_FROM = "Learning Guide <no-reply@example.test>";
  originalCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = (() => ({
    sendMail: async (mail: Mail) => {
      if (transportMode === "fail") throw Object.assign(new Error("smtp unavailable"), { code: "ETIMEDOUT" });
      mails.push(mail);
      return { messageId: `<${mails.length}@example.test>`, accepted: [mail.to], rejected: [] };
    },
  })) as unknown as typeof nodemailer.createTransport;

  store = await import("../../services/productStore");
  notifications = await import("../../services/notifications/service");
  email = await import("../../services/notifications/email");
  scheduler = await import("../../services/notifications/scheduler");
  emailService = await import("../../services/emailService");
  await store.ensureProductData();
  await store.persistDataMigrations();
});

after(async () => {
  nodemailer.createTransport = originalCreateTransport;
  process.chdir(originalCwd);
  process.env = originalEnvironment;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) await rm(isolatedCwd, { recursive: true, force: true });
});

beforeEach(() => {
  mails = [];
  transportMode = "ok";
});

async function cleanUser(emailAddress: string, nickname = "Margaret") {
  const user = await verifiedUser(store, emailAddress, nickname);
  await store.editProductData((data) => {
    data.notifications = data.notifications.filter((item) => item.userId !== user.id);
    data.notificationLog = (data.notificationLog || []).filter((item) => item.userId !== user.id);
  });
  return user;
}

async function activeSubscription(userId: string, patch: Partial<{ validTo: string; cancelAtPeriodEnd: boolean; state: "active" | "cancel_at_period_end" | "grace" | "expired" }> = {}) {
  await purchaseCourse(store, userId);
  const subscriptionId = await store.editProductData((data) => {
    const subscription = data.subscriptions
      .filter((item) => item.userId === userId && item.source === "purchase" && !item.supersededBy)
      .sort((left, right) => right.validTo.localeCompare(left.validTo))[0];
    Object.assign(subscription, { state: "active", cancelAtPeriodEnd: false, graceEndsAt: null }, patch);
    return subscription.id;
  });
  const data = await store.ensureProductData();
  return data.subscriptions.find((item) => item.id === subscriptionId)!;
}

/* ------------------------------------------------------------------ *
 * §6 fixed layout and rendering
 * ------------------------------------------------------------------ */

test("renewal reminder email renders the fixed layout, HKT date, amount and app deep link", async () => {
  const rendered = email.renderNotificationEmail({
    templateId: "SUB_RENEWAL_REMINDER",
    locale: "en-GB",
    appUrl: APP_URL,
    now: "2026-12-11T02:00:00.000Z",
    params: {
      plan_name: "Everything · 12 months",
      scope_name: "Everything",
      renewal_date: "2026-12-16T02:00:00.000Z",
      renewal_amount: 14900,
      user_name: "Margaret",
    },
  });
  assert.equal(rendered.subject, "Your subscription renews soon");
  assert.match(rendered.html, /data-email-layout="notification-p0"/);
  assert.match(rendered.html, /Learning Guide/);
  assert.match(rendered.html, /Hi Margaret,/);
  assert.match(rendered.html, /16 December 2026/);
  assert.match(rendered.html, /US\$149\.00/);
  assert.match(rendered.html, /href="https:\/\/learningguide\.test\/en-GB\/my-learning\/subscription"/);
  assert.match(rendered.html, /Privacy policy/);
  assert.match(rendered.text, /16 December 2026/);
  assert.match(rendered.text, /US\$149\.00/);
});

test("live session email renders session date and time with (HKT), Chinese included", () => {
  const params = {
    session_title: "Reading Plato's Republic",
    group_name: "Philosophy Circle",
    session_date: "2026-11-12T10:00:00.000Z",
    session_time: "2026-11-12T11:00:00.000Z",
    session_link: "/portal/study-groups/sessions/1",
    user_name: "Margaret",
  };
  const en = email.renderNotificationEmail({ templateId: "LIVE_SESSION_REMINDER", locale: "en-GB", appUrl: APP_URL, params });
  assert.match(en.html, /12 November 2026/);
  assert.match(en.html, /7:00 PM \(HKT\)/);
  assert.match(en.html, /href="https:\/\/learningguide\.test\/en-GB\/portal\/study-groups\/sessions\/1"/);
  const zh = email.renderNotificationEmail({ templateId: "LIVE_SESSION_REMINDER", locale: "zh-CN", appUrl: APP_URL, params });
  assert.match(zh.html, /2026年11月12日/);
  assert.match(zh.html, /19:00 \(HKT\)/);
});

test("a missing variable blocks the email and is reported as missing data", () => {
  assert.throws(
    () => email.renderNotificationEmail({
      templateId: "SUB_RENEWAL_REMINDER",
      locale: "en-GB",
      appUrl: APP_URL,
      params: { plan_name: "Everything · 12 months", renewal_date: "2026-12-16T02:00:00.000Z", user_name: "Margaret" },
    }),
    (error: unknown) => error instanceof Error && error.name === "MissingNotificationDataError",
  );
});

/* ------------------------------------------------------------------ *
 * §6 Delivery results without email logs
 * ------------------------------------------------------------------ */

test("template test mail reports success and failure without recording either attempt", async (t) => {
  const input = {
    templateId: "SUB_RENEWAL_REMINDER",
    operator: "ops",
    operatorEmail: "qa@example.test",
    channel: "email",
    language: "en",
  } as const;
  const before = await store.readProductData();
  const info = t.mock.method(console, "info", () => {});
  const success = await notifications.sendTemplateTest(input);
  assert.equal(success.ok, true);
  assert.equal("logId" in success, false);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, input.operatorEmail);
  assert.ok(mails[0].subject.startsWith("[TEST] "));
  transportMode = "fail";
  const failure = await notifications.sendTemplateTest(input);
  assert.equal(failure.ok, false);
  if (!failure.ok) assert.equal(failure.code, "email_failed");
  assert.equal("logId" in failure, false);
  const after = await store.readProductData();
  assert.deepEqual(after.notificationLog, before.notificationLog);
  assert.deepEqual(after.notifications, before.notifications);
  assert.equal(info.mock.calls.some(({ arguments: args }) => String(args[0]).includes('"type":"mail"')), false);
});

test("a successful SMTP send creates no email log", async () => {
  const user = await cleanUser("email-sent@example.test");
  const result = await email.sendNotificationEmailForUser({
    userId: user.id,
    templateId: "SUB_RENEWAL_REMINDER",
    appUrl: APP_URL,
    params: { plan_name: "Everything · 12 months", renewal_date: "2026-12-16T02:00:00.000Z", renewal_amount: 14900, user_name: "Margaret" },
  });
  assert.equal(result.ok, true);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, user.email);
  assert.match(String(mails[0].html), /data-email-layout="notification-p0"/);
  const data = await store.ensureProductData();
  const logs = (data.notificationLog || []).filter((item) => item.userId === user.id && item.channel === "email");
  assert.equal(logs.length, 0);
  assert.equal("logId" in result, false);
});

test("shutdown waits for SMTP and its claim receipt before closing the store", { timeout: 10000 }, async t => {
  const user = await cleanUser("mail-drain@example.test");
  const eventKey = "failed:drain:1";
  await notifications.emitNotificationEvent({
    eventType: "SUB_RENEWAL_FAILED", userId: user.id, eventKey,
    params: { plan_name: "Everything", scope_name: "Everything", renewal_amount: 1000, grace_end_date: new Date().toISOString() },
  });
  const entered = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const sends: string[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (message: Mail) => {
      sends.push(message.to);
      entered.resolve();
      await delivered.promise;
      return { accepted: [message.to], rejected: [] };
    }
  }));
  let releaseStore: Promise<unknown> | undefined;
  let stopped = false;
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    scheduler.startNotificationScheduler();
    t.mock.timers.tick(scheduler.NOTIFICATION_JOB_TICK_MS);
    await entered.promise;
    const read = async () => (await store.readProductData()).notifications.find(n => n.eventKey === eventKey)!;
    assert.ok("emailClaimedAt" in await read());
    releaseStore = store.editProductData(async () => {
      locked.resolve();
      await commit.promise;
    });
    await locked.promise;
    const stopping = Promise.resolve(scheduler.stopNotificationScheduler()).then(() => { stopped = true; });
    await Promise.resolve();
    const stoppedDuringSend = stopped;
    delivered.resolve();
    // A provider receipt alone is insufficient. The write queue still
    // holds the local claim completion behind the transaction above.
    await new Promise<void>(resolve => setImmediate(resolve));
    const stoppedBeforeCommit = stopped;
    commit.resolve();
    await releaseStore;
    await stopping;
    assert.equal(stoppedDuringSend, false);
    assert.equal(stoppedBeforeCommit, false);
    assert.equal("emailClaimedAt" in await read(), false);
    assert.equal("params" in await read(), false);
    await email.dispatchPendingNotificationEmails({ now: new Date(Date.now() + 11 * 60_000), appUrl: APP_URL });
    assert.deepEqual(sends, [user.email]);
  } finally {
    delivered.resolve();
    commit.resolve();
    await releaseStore;
    await scheduler.stopNotificationScheduler();
  }
});

test("an SMTP failure keeps the in-app message without logging or resending the email", async () => {
  const user = await cleanUser("email-failed@example.test");
  const event = await notifications.emitNotificationEvent({
    eventType: "SUB_RENEWAL_FAILED",
    eventKey: "failed:smtp:1",
    userId: user.id,
    params: {
      plan_name: "Everything · 12 months",
      scope_name: "Everything",
      renewal_amount: 14900,
      grace_end_date: "2026-12-19T02:00:00.000Z",
      user_name: "Margaret",
    },
  });
  assert.equal(event.created, true);
  transportMode = "fail";
  const summary = await email.dispatchPendingNotificationEmails({ appUrl: APP_URL });
  assert.equal(summary.attempted, 1);
  assert.equal(summary.failed, 1);
  const data = await store.ensureProductData();
  assert.equal(data.notifications.some((item) => item.userId === user.id && item.templateId === "SUB_RENEWAL_FAILED"), true);
  const failed = (data.notificationLog || []).filter((item) => item.userId === user.id && item.channel === "email");
  assert.equal(failed.length, 0);
  const afterLease = new Date(Date.now() + 11 * 60_000);
  assert.equal((await email.dispatchPendingNotificationEmails({ now: afterLease })).attempted, 0);
});

test("an unverified address is neither emailed nor logged", async () => {
  const user = await store.registerUser({ email: "email-unverified@example.test", password: "password1", nickname: "Margaret" });
  const result = await email.sendNotificationEmailForUser({
    userId: user.id,
    templateId: "SUB_RENEWAL_REMINDER",
    appUrl: APP_URL,
    params: { plan_name: "Everything · 12 months", renewal_date: "2026-12-16T02:00:00.000Z", renewal_amount: 14900, user_name: "Margaret" },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "email_not_verified");
  assert.equal(mails.length, 0);
  const data = await store.ensureProductData();
  const log = (data.notificationLog || []).find((item) => item.userId === user.id && item.channel === "email");
  assert.equal(log, undefined);
});

/* ------------------------------------------------------------------ *
 * §7 daily renewal reminders (10:00 HKT, D-30 and D-5 per billing period)
 * ------------------------------------------------------------------ */

test("renewal reminder: due only five HKT days before the period end and not before 10:00 HKT", () => {
  const periodEnd = "2026-12-16T02:00:00.000Z"; // 10:00 HKT
  assert.equal(scheduler.isRenewalReminderDue(periodEnd, new Date("2026-12-11T02:00:00.000Z")), true);
  assert.equal(scheduler.isRenewalReminderDue(periodEnd, new Date("2026-12-11T01:59:00.000Z")), true, "HKT day, not the instant");
  assert.equal(scheduler.isRenewalReminderDue(periodEnd, new Date("2026-12-10T02:00:00.000Z")), false, "six days before");
  assert.equal(scheduler.isRenewalReminderDue(periodEnd, new Date("2026-12-12T02:00:00.000Z")), false, "four days before");
});

test("renewal reminder job creates one in-app message and one email per billing period", async () => {
  const user = await cleanUser("renewal-due@example.test");
  const subscription = await activeSubscription(user.id, { validTo: "2026-12-16T02:00:00.000Z" });
  const now = new Date("2026-12-11T02:00:00.000Z");
  const first = await scheduler.runRenewalReminderJob({ now, appUrl: APP_URL });
  assert.equal(first.ran, true);
  assert.equal(first.created, 1);
  assert.equal(first.emailsSent, 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "Your subscription renews soon");
  assert.match(String(mails[0].html), /16 December 2026/);

  const data = await store.ensureProductData();
  const rows = data.notifications.filter((item) => item.userId === user.id && item.templateId === "SUB_RENEWAL_REMINDER");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].eventKey, `${subscription.id}:2026-12-16T02:00:00.000Z:SUB_RENEWAL_REMINDER`);
  assert.equal(rows[0].category, "subscription");
  const emailLogs = (data.notificationLog || []).filter((item) => item.notificationId === rows[0].id && item.channel === "email");
  assert.equal(emailLogs.length, 0);

  const second = await scheduler.runRenewalReminderJob({ now, force: true, appUrl: APP_URL });
  assert.equal(second.created, 0, "the billing period is idempotent");
  assert.equal(mails.length, 1, "no second email");
});

test("a second instance's dispatcher does not mail a renewal row the job is already sending (N2)", async () => {
  const user = await cleanUser("renewal-claim@example.test");
  await activeSubscription(user.id, { validTo: "2027-01-16T02:00:00.000Z" });
  const now = new Date("2027-01-11T02:00:00.000Z");
  let calls = 0;
  let dispatched: Awaited<ReturnType<typeof email.dispatchPendingNotificationEmails>> | null = null;
  const send: import("../../services/notifications/email").SendEmail = async (input) => {
    calls += 1;
    if (calls === 1) dispatched = await email.dispatchPendingNotificationEmails({ now, appUrl: APP_URL, send });
    mails.push({ to: input.to, subject: input.subject, text: input.text, html: input.html });
    return { messageId: "<claim@example.test>" };
  };
  const summary = await scheduler.runRenewalReminderJob({ now, force: true, appUrl: APP_URL, send });
  assert.equal(summary.emailsSent, 1);
  assert.equal(dispatched!.attempted, 0, "the dispatcher skips the claimed row");
  assert.equal(calls, 1, "one send in total");
  const data = await store.ensureProductData();
  const row = data.notifications.find((item) => item.userId === user.id && item.templateId === "SUB_RENEWAL_REMINDER")!;
  assert.equal((data.notificationLog || []).filter((item) => item.notificationId === row.id && item.channel === "email").length, 0);
});

test("renewal reminder is skipped when auto-renewal is off, six days out, or before 10:00 HKT", async () => {
  const off = await cleanUser("renewal-off@example.test");
  await activeSubscription(off.id, { validTo: "2026-12-16T02:00:00.000Z", cancelAtPeriodEnd: true });
  const sixDays = await cleanUser("renewal-six@example.test");
  await activeSubscription(sixDays.id, { validTo: "2026-12-17T02:00:00.000Z" });
  const due = await cleanUser("renewal-window@example.test");
  await activeSubscription(due.id, { validTo: "2026-12-16T02:00:00.000Z" });

  const beforeTen = await scheduler.runRenewalReminderJob({ now: new Date("2026-12-11T01:00:00.000Z"), appUrl: APP_URL });
  assert.equal(beforeTen.ran, false);
  assert.equal(beforeTen.reason, "before_window");

  const ten = await scheduler.runRenewalReminderJob({ now: new Date("2026-12-11T02:00:00.000Z"), force: true, appUrl: APP_URL });
  assert.equal(ten.ran, true);
  assert.equal(ten.created, 1, "only the five-days, auto-renew-on subscription is due");
  const data = await store.ensureProductData();
  assert.equal(data.notifications.some((item) => item.userId === off.id && item.templateId === "SUB_RENEWAL_REMINDER"), false);
  assert.equal(data.notifications.some((item) => item.userId === sixDays.id && item.templateId === "SUB_RENEWAL_REMINDER"), false);
  assert.equal(data.notifications.some((item) => item.userId === due.id && item.templateId === "SUB_RENEWAL_REMINDER"), true);
});

test("D-30 and D-5 use the Hong Kong renewal day in both inbox languages and captured SMTP text and HTML", async () => {
  const validTo = "2027-04-13T18:00:00Z"; // 02:00 HKT on 14 April.
  const recipients: Array<{
    user: Awaited<ReturnType<typeof cleanUser>>;
    subscription: Awaited<ReturnType<typeof activeSubscription>>;
    locale: "en-GB" | "zh-CN";
  }> = [];
  for (const locale of ["en-GB", "zh-CN"] as const) {
    const user = await cleanUser(`hkt-renewal-${locale.toLowerCase()}@example.test`);
    await store.editProductData(data => { data.users.find(row => row.id === user.id)!.locale = locale; });
    const subscription = await activeSubscription(user.id, { validTo });
    assert.equal(scheduler.renewalReminderEligible(subscription), true);
    assert.equal(scheduler.renewalReminderEligible({ ...subscription, supersededBy: "upgrade" }), false);
    recipients.push({ user, subscription, locale });
  }
  const april = { "en-GB": "14 Apr 2027", "zh-CN": "2027年4月14日", emailEnglish: "14 April 2027" };
  const october = { "en-GB": "14 Oct 2027", "zh-CN": "2027年10月14日", emailEnglish: "14 October 2027" };
  const nextValidTo = "2027-10-13T18:00:00Z";
  for (const [end, dates, days, day, previousDay] of [
    [validTo, april, 30, "2027-03-15", "2027-03-14"],
    [validTo, april, 5, "2027-04-09", "2027-04-08"],
    [nextValidTo, october, 30, "2027-09-14", "2027-09-13"],
    [nextValidTo, october, 5, "2027-10-09", "2027-10-08"],
  ] as const) {
    if (end === nextValidTo && days === 30) {
      await store.editProductData(data => {
        for (const { subscription } of recipients) {
          data.subscriptions.find(row => row.id === subscription.id)!.validTo = nextValidTo;
        }
      });
    }
    const templateId = days === 30 ? "SUB_RENEWAL_REMINDER_D30" : "SUB_RENEWAL_REMINDER";
    const now = new Date(`${day}T02:00:00.000Z`);
    const before = mails.length;
    assert.equal(scheduler.isRenewalReminderDue(end, now, days), true);
    const early = await scheduler.runRenewalReminderJob({ now: `${previousDay}T02:00:00.000Z`, appUrl: APP_URL });
    assert.equal(early.created, 0, "the UTC date must not trigger reminders a day early");
    const beforeTen = await scheduler.runRenewalReminderJob({ now: `${day}T01:59:59Z`, appUrl: APP_URL });
    assert.equal(beforeTen.reason, "before_window");
    assert.equal(mails.length, before);

    const run = await scheduler.runRenewalReminderJob({ now, appUrl: APP_URL });
    assert.equal(run.created, recipients.length);
    assert.equal(run.emailsSent, recipients.length);
    const replay = await scheduler.runRenewalReminderJob({ now, force: true, appUrl: APP_URL });
    assert.equal(replay.created, 0);
    const sent = mails.slice(before);
    assert.equal(sent.length, recipients.length);
    const data = await store.readProductData();
    for (const { user, subscription, locale } of recipients) {
      const rows = data.notifications.filter(row => row.userId === user.id && row.templateId === templateId &&
        row.eventKey === `${subscription.id}:${end}:${templateId}`);
      assert.equal(rows.length, 1);
      assert.equal(data.subscriptions.find(row => row.id === subscription.id)?.validTo, end);
      const mail = sent.find(item => item.to === user.email);
      assert.ok(mail?.html);
      const emailDate = locale === "en-GB" ? dates.emailEnglish : dates[locale];
      for (const [body, expected] of [[mail.text, emailDate], [mail.html, emailDate], [rows[0].body, dates[locale]]] as const) {
        assert.ok(body.includes(expected), `${templateId} ${locale} must show the Hong Kong renewal day: ${expected}`);
        assert.doesNotMatch(body, /13 (?:Apr(?:il)?|Oct(?:ober)?) 2027|2027年(?:4|10)月13日/);
      }
      for (const language of ["en-GB", "zh-CN"] as const) {
        assert.ok(rows[0].copies?.[language]?.body.includes(dates[language]));
      }
    }
  }
});

test("subscription expiry notices cover cancellation and grace after a learner read, but not an auto-renewing pending period", async () => {
  const now = new Date("2026-12-11T02:00:00.000Z");
  const expiredAt = "2026-12-11T01:59:00.000Z";
  const cancelledUser = await cleanUser("expiry-cancelled@example.test");
  const graceUser = await cleanUser("expiry-grace@example.test");
  const pendingUser = await cleanUser("expiry-pending@example.test");
  const supersededUser = await cleanUser("expiry-superseded@example.test");
  const oldUser = await cleanUser("expiry-old@example.test");
  const cancelled = await activeSubscription(cancelledUser.id, { validTo: expiredAt, cancelAtPeriodEnd: true, state: "cancel_at_period_end" });
  const grace = await activeSubscription(graceUser.id, { validTo: expiredAt, cancelAtPeriodEnd: false, state: "grace" });
  const pending = await activeSubscription(pendingUser.id, { validTo: expiredAt, cancelAtPeriodEnd: false, state: "active" });
  const superseded = await activeSubscription(supersededUser.id, { validTo: expiredAt, cancelAtPeriodEnd: true, state: "cancel_at_period_end" });
  const old = await activeSubscription(oldUser.id, { validTo: "2026-12-09T01:59:00.000Z", cancelAtPeriodEnd: true, state: "cancel_at_period_end" });
  await store.editProductData(data => {
    data.subscriptions.find(item => item.id === grace.id)!.graceEndsAt = expiredAt;
    data.subscriptions.find(item => item.id === pending.id)!.graceEndsAt = null;
    data.subscriptions.find(item => item.id === superseded.id)!.supersededBy = "replacement-subscription";
  });

  // Learner overview can mark an ended subscription expired before the job runs.
  await Promise.all([cancelledUser, graceUser, pendingUser, supersededUser, oldUser].map(user => store.getLearningOverview(user.id)));
  const scheduled = await Promise.all([
    scheduler.runSubscriptionExpiryNotificationJob({ now }),
    scheduler.runSubscriptionExpiryNotificationJob({ now }),
  ]);
  const after = await store.ensureProductData();
  const noticesFor = (userId: string) => after.notifications.filter(item => item.userId === userId && item.templateId === "SUB_EXPIRED");
  const replay = await scheduler.runSubscriptionExpiryNotificationJob({ now });

  assert.equal(scheduled.reduce((sum, result) => sum + result.created, 0), 2, "parallel job retries create one notice per eligible subscription");
  assert.equal(noticesFor(cancelledUser.id).length, 1);
  assert.equal(noticesFor(graceUser.id).length, 1);
  assert.equal(noticesFor(pendingUser.id).length, 0, "do not expire an active auto-renewal while its webhook is pending");
  assert.equal(noticesFor(supersededUser.id).length, 0, "do not notify for a source replaced by an upgrade");
  assert.equal(noticesFor(oldUser.id).length, 0, "do not backfill an expiry older than the 24-hour restart window");
  assert.deepEqual(replay, { ran: true, eligible: 0, created: 0, skipped: 0 }, "a settled replay avoids another write");
  assert.equal(noticesFor(cancelledUser.id)[0].eventKey, `${cancelled.id}:SUB_EXPIRED:${expiredAt}`);
  assert.equal(noticesFor(graceUser.id)[0].eventKey, `${grace.id}:SUB_EXPIRED:${expiredAt}`);
});

/* ------------------------------------------------------------------ *
 * §6 deferred email for events written outside the notification service
 * ------------------------------------------------------------------ */

test("the dispatcher sends the renewal-failed email written by the subscription write point, once", async () => {
  const user = await cleanUser("renewal-failed-email@example.test");
  const event = await notifications.emitNotificationEvent({
    eventType: "SUB_RENEWAL_FAILED",
    eventKey: "failed:dispatch:1",
    userId: user.id,
    params: {
      plan_name: "Everything · 12 months",
      scope_name: "Everything",
      renewal_amount: 14900,
      grace_end_date: "2026-12-19T02:00:00.000Z",
      user_name: "Margaret",
    },
  });
  assert.equal(event.created, true);
  const first = await email.dispatchPendingNotificationEmails({ appUrl: APP_URL });
  assert.equal(first.attempted, 1);
  assert.equal(first.sent, 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "Action needed: your renewal payment didn't go through");
  assert.match(String(mails[0].html), /19 December 2026/);
  assert.match(String(mails[0].html), /US\$149\.00/);
  const second = await email.dispatchPendingNotificationEmails({ appUrl: APP_URL, now: new Date(Date.now() + 11 * 60_000) });
  assert.equal(second.attempted, 0);
  assert.equal(mails.length, 1);
});

/* ------------------------------------------------------------------ *
 * §7 Live Session reminder: the existing T-10 write point's email gets the
 * fixed layout without writing a send log.
 * ------------------------------------------------------------------ */

test("the T-10 Live Session email uses the fixed layout, app deep link and leaves no email log", async () => {
  const user = await cleanUser("live-session-mail@example.test");
  const notification = await store.recordUserNotification(
    user.id,
    "Live Session reminder",
    'Reading Plato\'s Republic in the Study Group "Philosophy Circle" starts in 10 minutes.',
    "session-1",
    {
      "en-GB": { title: "Live Session reminder", body: "Reading Plato's Republic starts in 10 minutes." },
      "zh-CN": { title: "直播课提醒", body: "《理想国》将在 10 分钟后开始。" },
    },
  );
  await emailService.sendStudyGroupReminderEmail({
    to: user.email!,
    subject: "Live Session reminder",
    text: "Reading Plato's Republic starts in 10 minutes.",
    link: "/portal/study-groups/sessions/session-1",
    locale: "en-GB",
  });
  assert.equal(mails.length, 1);
  assert.match(String(mails[0].html), /data-email-layout="notification-p0"/);
  assert.match(String(mails[0].html), /href="https:\/\/learningguide\.test\/portal\/study-groups\/sessions\/session-1"/);
  const data = await store.ensureProductData();
  const log = (data.notificationLog || []).find((item) => item.notificationId === notification.id && item.channel === "email");
  assert.equal(log, undefined);
});

test("a Live Session email failure reaches the caller without writing a send log", async () => {
  const user = await cleanUser("live-session-mail-fail@example.test");
  const notification = await store.recordUserNotification(user.id, "Live Session reminder", "Starts in 10 minutes.", "session-2");
  transportMode = "fail";
  await assert.rejects(
    () => emailService.sendStudyGroupReminderEmail({ to: user.email!, subject: "Live Session reminder", text: "Starts in 10 minutes.", link: "/portal/study-groups/sessions/session-2", locale: "en-GB" }),
    (error: unknown) => error instanceof Error && error.name === "EmailDeliveryError",
  );
  const data = await store.ensureProductData();
  const log = (data.notificationLog || []).find((item) => item.notificationId === notification.id && item.channel === "email");
  assert.equal(log, undefined);
});

/* ------------------------------------------------------------------ *
 * §7 180-day clean-up
 * ------------------------------------------------------------------ */

test("retention job removes notification and log rows older than 180 days", async () => {
  const user = await cleanUser("retention@example.test");
  const now = new Date("2026-12-11T02:00:00.000Z");
  const old = new Date(now.getTime() - 200 * 86400000).toISOString();
  const fresh = new Date(now.getTime() - 10 * 86400000).toISOString();
  await store.editProductData((data) => {
    data.notifications.unshift(
      { id: "notification_old_retention", userId: user.id, title: "Old", body: "Old", readAt: null, createdAt: old, category: "announcement", language: "en" },
      { id: "notification_fresh_retention", userId: user.id, title: "Fresh", body: "Fresh", readAt: null, createdAt: fresh, category: "announcement", language: "en" },
    );
    data.notificationLog ||= [];
    data.notificationLog.unshift(
      { id: "nlog_old_retention", notificationId: "notification_old_retention", userId: user.id, channel: "in_app", status: "delivered", failureReason: null, occurredAt: old, isTest: false },
      { id: "nlog_fresh_retention", notificationId: "notification_fresh_retention", userId: user.id, channel: "in_app", status: "delivered", failureReason: null, occurredAt: fresh, isTest: false },
    );
  });
  const result = await scheduler.runNotificationRetentionJob({ now, force: true });
  assert.equal(result.ran, true);
  assert.equal(result.notifications, 1);
  assert.equal(result.logs, 1);
  const data = await store.ensureProductData();
  assert.equal(data.notifications.some((item) => item.id === "notification_old_retention"), false);
  assert.equal(data.notifications.some((item) => item.id === "notification_fresh_retention"), true);
  assert.equal((data.notificationLog || []).some((item) => item.id === "nlog_old_retention"), false);
  assert.equal((data.notificationLog || []).some((item) => item.id === "nlog_fresh_retention"), true);
});
