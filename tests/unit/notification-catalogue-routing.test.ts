// NTF-REV-02/05: the five legacy catalogue templates (HelpDesk reply, the
// four Live Session events) must go through one template-aware send path:
// enabled switches, operator copy, rendering, event-key dedupe and the email
// channel (with the verified-address check) all apply. These tests wire the
// real product store, the real Study Group service and the real runtime
// notifier, so the trigger-to-storage chain is exercised end to end.
//
// Red-first: written before services/notifications/service.ts exported
// emitCatalogueNotification and modules/group-study/runtime.ts exported
// studyGroupNotify.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import { createStudyGroupRepository } from "../../modules/group-study/repository";
import { createStudyGroupService, type StudyGroupService } from "../../modules/group-study/service";

const originalCwd = process.cwd();
const originalEnv = { ...process.env };
let isolatedCwd = "";
let store: typeof import("../../services/productStore");
let notifications: typeof import("../../services/notifications/service");
let runtime: typeof import("../../modules/group-study/runtime");
let originalCreateTransport: typeof nodemailer.createTransport;

type Mail = { to: string; subject: string; text: string };
let mails: Mail[] = [];

const APP_URL = "https://learningguide.test";

before(async () => {
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-catalogue-routing-"));
  process.chdir(isolatedCwd);
  process.env.APP_ENV = "DEV";
  process.env.STORAGE_BACKEND = "local";
  delete process.env.DATABASE_URL;
  delete process.env.STUDY_GROUP_STORE;
  delete process.env.LIVEKIT_PROJECTS_JSON;
  process.env.NEXT_PUBLIC_APP_URL = APP_URL;
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_USER = "sender@example.test";
  process.env.SMTP_PASS = "test-only";
  process.env.SMTP_FROM = "Learning Guide <no-reply@example.test>";
  originalCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = (() => ({
    sendMail: async (mail: Mail) => {
      mails.push(mail);
      return { messageId: `<${mails.length}@example.test>`, accepted: [mail.to], rejected: [] };
    },
  })) as unknown as typeof nodemailer.createTransport;

  store = await import("../../services/productStore");
  notifications = await import("../../services/notifications/service");
  runtime = await import("../../modules/group-study/runtime");
  await store.ensureProductData();
  await store.persistDataMigrations();
});

after(async () => {
  nodemailer.createTransport = originalCreateTransport;
  process.chdir(originalCwd);
  process.env = originalEnv;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) await rm(isolatedCwd, { recursive: true, force: true });
});

type TestUser = { id: string; email: string; nickname: string; locale: "en-GB" | "zh-CN" };

let userSeq = 0;
async function makeUser(options: { verified?: boolean; locale?: "en-GB" | "zh-CN" } = {}): Promise<TestUser> {
  userSeq += 1;
  const email = `catalogue-${userSeq}@example.test`;
  const user = await store.registerUser({ email, password: "password1", nickname: `Student ${userSeq}` });
  if (options.verified !== false) await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
  if (options.locale && options.locale !== "en-GB") await store.setUserLocale(user.id, options.locale);
  const stored = await store.getUserById(user.id);
  assert.ok(stored);
  return { id: stored.id, email: stored.email ?? email, nickname: stored.nickname, locale: stored.locale };
}

async function setTemplate(id: string, patch: { enabled?: boolean; en?: Record<string, string>; zh?: Record<string, string> }) {
  const result = await notifications.updateTemplate({
    id,
    enabled: patch.enabled,
    en: patch.en as never,
    zh: patch.zh as never,
    operator: "test-operator",
  });
  assert.equal(result.ok, true, JSON.stringify(result));
}

async function rowsFor(userId: string, templateId: string) {
  const data = await store.ensureProductData();
  return data.notifications.filter((item) => item.userId === userId && item.templateId === templateId && !item.isTest);
}

function minutesFromNow(minutes: number) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

const profiles = new Map<string, { id: string; displayName: string; email: string | null; locale: "en-GB" | "zh-CN" }>();

function serviceFor(directory = path.join(isolatedCwd, "sg-" + randomUUID()), notify = runtime.studyGroupNotify,
  withdraw = store.withdrawStudyGroupReminders, now = () => new Date()): StudyGroupService {
  return createStudyGroupService({
    repository: createStudyGroupRepository(directory),
    now,
    hasCourseAccess: async () => true,
    courseSummary: async (courseId) => ({ id: courseId, title: "Course", slug: "course" }),
    accessibleCourses: async () => [],
    userProfile: async (userId) => profiles.get(userId) ?? null,
    notify,
    accountActive: async () => true,
    listReminders: async () => [],
    withdrawReminders: async (input) => { await withdraw(input); },
    sendMail: async () => undefined,
    sessionLink: (sessionId, locale) => `${APP_URL}/${locale}/portal/study-groups/sessions/${sessionId}`,
    liveKit: { apiKey: "", apiSecret: "", url: "" },
    tokenLogKey: () => null,
  });
}

function remember(user: TestUser) {
  profiles.set(user.id, { id: user.id, displayName: user.nickname, email: user.email, locale: user.locale });
}

async function groupWithMember(owner: TestUser, member: TestUser, title: string, service = serviceFor()) {
  remember(owner);
  remember(member);
  const group = await service.createGroup({ actorUserId: owner.id, title, courseId: "course-1", about: "Routing test." });
  await service.joinGroup({ actorUserId: member.id, groupId: group.id });
  return { service, group };
}

test("a catalogue event uses the operator's edited copy when the template is on", async () => {
  const user = await makeUser();
  await setTemplate("LIVE_SESSION_BOOKED", {
    enabled: true,
    en: {
      title: "Reserved: {{session_title}}",
      message: "Your seat for {{session_title}} in {{group_name}} is saved.",
      buttonText: "View session",
    },
  });
  const owner = await makeUser();
  const { service, group } = await groupWithMember(owner, user, "Operator copy group");
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Copy session",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });

  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });

  const rows = await rowsFor(user.id, "LIVE_SESSION_BOOKED");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Reserved: Copy session");
  assert.match(rows[0].body, /Your seat for Copy session in Operator copy group is saved\./);
  assert.equal(rows[0].sessionId, session.id);
  assert.ok(rows[0].eventKey?.includes(session.id) && rows[0].eventKey.includes(user.id));
});

test("LIVE_SESSION_BOOKED fires once per booking and the event key dedupes a replay", async () => {
  const user = await makeUser();
  await setTemplate("LIVE_SESSION_BOOKED", { enabled: true });
  const owner = await makeUser();
  const { service, group } = await groupWithMember(owner, user, "Booking group");
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Booking session",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });

  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });
  // A second plan while the first is live is a no-op in the module.
  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });

  const rows = await rowsFor(user.id, "LIVE_SESSION_BOOKED");
  assert.equal(rows.length, 1);
  const replay = await notifications.emitCatalogueNotification({
    templateId: "LIVE_SESSION_BOOKED",
    userId: user.id,
    eventKey: rows[0].eventKey!,
    params: {
      session_title: "Booking session", group_name: "Booking group",
      session_date: session.startsAt, session_time: session.startsAt,
      session_link: `${APP_URL}/en-GB/portal/study-groups/sessions/${session.id}`,
    },
    channels: ["in_app"],
    sessionId: session.id,
  });
  assert.equal(replay.created, false);
  assert.equal((replay as { reason: string }).reason, "duplicate");
  assert.equal((await rowsFor(user.id, "LIVE_SESSION_BOOKED")).length, 1);
});

test("a switched-off template writes no in-app row and sends no email", async () => {
  const user = await makeUser();
  await setTemplate("LIVE_SESSION_RESCHEDULED", { enabled: false });
  const before = (await store.ensureProductData()).notifications.filter((item) => item.userId === user.id).length;
  const beforeMails = mails.length;

  const result = await notifications.emitCatalogueNotification({
    templateId: "LIVE_SESSION_RESCHEDULED",
    userId: user.id,
    eventKey: `session:off:${randomUUID()}`,
    params: {
      session_title: "Off session", group_name: "Off group",
      session_date: minutesFromNow(60), session_time: minutesFromNow(60),
      session_link: "/portal/study-groups/sessions/off",
    },
    channels: ["in_app", "email"],
  });

  assert.equal(result.created, false);
  assert.equal((result as { reason: string }).reason, "disabled");
  const after = (await store.ensureProductData()).notifications.filter((item) => item.userId === user.id).length;
  assert.equal(after, before, "no in-app row while off");
  assert.equal(mails.length, beforeMails, "no email while off");
  const data = await store.ensureProductData();
  const emailLogs = (data.notificationLog || []).filter((item) => item.userId === user.id && item.channel === "email" && item.status !== "failed");
  assert.equal(emailLogs.length, 0);
});

test("the T-10 reminder follows its switch, renders operator copy, and only emails verified addresses", async () => {
  const verified = await makeUser({ verified: true });
  const unverified = await makeUser({ verified: false });
  await setTemplate("LIVE_SESSION_REMINDER", {
    enabled: true,
    en: {
      title: "Soon: {{session_title}}",
      message: "{{session_title}} starts at {{session_time}} on {{session_date}}.",
      buttonText: "Join now",
      subject: "Reminder: {{session_title}}",
      emailBody: "Hi {{user_name}},\n\n{{session_title}} starts soon.",
      emailButtonText: "Join now",
    },
  });
  const owner = await makeUser();
  remember(owner);
  remember(verified);
  remember(unverified);
  const service = serviceFor();
  const group = await service.createGroup({ actorUserId: owner.id, title: "Reminder group", courseId: "course-1", about: "Reminder routing." });
  await service.joinGroup({ actorUserId: verified.id, groupId: group.id });
  await service.joinGroup({ actorUserId: unverified.id, groupId: group.id });
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Reminder routed session",
    startsAt: minutesFromNow(5), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: verified.id, sessionId: session.id });
  await service.planToAttend({ actorUserId: unverified.id, sessionId: session.id });

  const beforeMails = mails.length;
  await service.dispatchDueReminders();

  for (const user of [verified, unverified]) {
    const rows = await rowsFor(user.id, "LIVE_SESSION_REMINDER");
    assert.equal(rows.length, 1, `${user.email} gets one reminder row`);
    assert.equal(rows[0].title, "Soon: Reminder routed session");
    assert.match(rows[0].body, /starts at/);
    assert.equal(rows[0].sessionId, session.id);
    assert.equal(rows[0].buttonLink, `/en-GB/portal/study-groups/sessions/${session.id}`);
    assert.equal(rows[0].copies?.["zh-CN"]?.buttonLink, `/zh-CN/portal/study-groups/sessions/${session.id}`);
  }
  // Reproduce a previously delivered link with an absolute Portal host.
  await store.editProductData((data) => {
    const row = data.notifications.find((item) => item.userId === verified.id
      && item.templateId === "LIVE_SESSION_REMINDER");
    assert.ok(row);
    assert.ok(row.copies?.["zh-CN"]);
    row.copies["zh-CN"].buttonLink = `${APP_URL}/en-GB/portal/study-groups/sessions/${session.id}?from=reminder#entry`;
  });
  const inbox = await notifications.listLearnerNotifications(verified.id, { language: "zh" });
  const reminder = inbox.items.find((item) => item.templateId === "LIVE_SESSION_REMINDER");
  assert.equal(reminder?.buttonLink, `/zh-CN/portal/study-groups/sessions/${session.id}?from=reminder#entry`);

  const sent = mails.slice(beforeMails);
  assert.equal(sent.some((mail) => mail.to === unverified.email), false, "the unverified address is never mailed");
  const verifiedMail = sent.find((mail) => mail.to === verified.email);
  assert.ok(verifiedMail, "the verified member is mailed");
  assert.equal(verifiedMail.subject, "Reminder: Reminder routed session");
  assert.ok(verifiedMail.text.includes(`${APP_URL}/en-GB/portal/study-groups/sessions/${session.id}`));

  const data = await store.ensureProductData();
  const unverifiedMailLog = (data.notificationLog || []).find(
    (item) => item.userId === unverified.id && item.channel === "email" && item.status === "failed",
  );
  assert.equal(unverifiedMailLog, undefined);
});

test("a switched-off reminder produces no in-app or email row on dispatch", async () => {
  const user = await makeUser();
  await setTemplate("LIVE_SESSION_REMINDER", { enabled: false });
  const owner = await makeUser();
  const { service, group } = await groupWithMember(owner, user, "Off reminder group");
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Off reminder session",
    startsAt: minutesFromNow(5), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });

  const beforeMails = mails.length;
  await service.dispatchDueReminders();

  assert.equal((await rowsFor(user.id, "LIVE_SESSION_REMINDER")).length, 0, "no in-app row while off");
  assert.equal(mails.length, beforeMails, "no email while off");
  const data = await store.ensureProductData();
  const emailLogs = (data.notificationLog || []).filter((item) => item.userId === user.id && item.channel === "email" && item.status !== "failed");
  assert.equal(emailLogs.length, 0);
});

test("LIVE_SESSION_CANCELLED and LIVE_SESSION_RESCHEDULED obey their switches", async () => {
  const user = await makeUser();
  const owner = await makeUser();
  const { service, group } = await groupWithMember(owner, user, "Switch group");
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Switch session",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });
  const beforeMoveMailCount = mails.length;

  // Rescheduled is off by default: the move sends nothing.
  await setTemplate("LIVE_SESSION_RESCHEDULED", { enabled: false });
  await service.editSession({ actorUserId: owner.id, groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(180) });
  await service.dispatchReschedules();
  assert.equal((await rowsFor(user.id, "LIVE_SESSION_RESCHEDULED")).length, 0, "rescheduled off: no row");

  await setTemplate("LIVE_SESSION_RESCHEDULED", {
    enabled: true,
    en: { title: "Moved: {{session_title}}", message: "{{session_title}} moved to {{session_time}} on {{session_date}}.", buttonText: "View session" },
  });
  await service.editSession({ actorUserId: owner.id, groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(240) });
  await service.dispatchReschedules();
  let moved = await rowsFor(user.id, "LIVE_SESSION_RESCHEDULED");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].title, "Moved: Switch session");
  const memberInbox = await notifications.listLearnerNotifications(user.id);
  const visibleMove = memberInbox.items.filter((item) => item.templateId === "LIVE_SESSION_RESCHEDULED");
  assert.equal(visibleMove.length, 1, "the actual learner inbox contains the moved session");
  assert.ok(visibleMove[0].buttonLink?.endsWith(`/sessions/${session.id}`));
  assert.equal((await notifications.listLearnerNotifications(owner.id)).items.some(
    (item) => item.templateId === "LIVE_SESSION_RESCHEDULED",
  ), false, "the host is not notified");
  assert.equal(mails.length, beforeMoveMailCount, "reschedule itself schedules no email");

  // Cancelled on: one row; then a second scenario with it off sends nothing.
  await setTemplate("LIVE_SESSION_CANCELLED", { enabled: true });
  await service.cancelSession({ actorUserId: owner.id, sessionId: session.id });
  assert.equal((await rowsFor(user.id, "LIVE_SESSION_CANCELLED")).length, 1);

  const session2 = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Off cancel session",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: user.id, sessionId: session2.id });
  await setTemplate("LIVE_SESSION_CANCELLED", { enabled: false });
  await service.cancelSession({ actorUserId: owner.id, sessionId: session2.id });
  assert.equal((await rowsFor(user.id, "LIVE_SESSION_CANCELLED")).length, 1, "cancelled off: no new row");
});

test("a move into T-10 queues the mail once and leaves one in-app reminder per recipient", async () => {
  const owner = await makeUser();
  const member = await makeUser();
  const directory = path.join(isolatedCwd, "data", "knowledge_system", "learning_guide", "study-group");
  const { service, group } = await groupWithMember(owner, member, "Queued mail", serviceFor(directory));
  await setTemplate("LIVE_SESSION_REMINDER", { enabled: true });
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Moved reminder",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: member.id, sessionId: session.id });
  const before = mails.length;
  const edit = { actorUserId: owner.id, groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(5) };
  await service.editSession(edit);
  await service.editSession(edit);
  await service.dispatchReschedules();
  await service.dispatchDueReminders();
  assert.equal(mails.length, before);
  for (const recipient of [owner, member]) {
    assert.equal((await rowsFor(recipient.id, "LIVE_SESSION_REMINDER")).length, 1);
  }
  const { dispatchPendingNotificationEmails } = await import("../../services/notifications/email");
  const { runNotificationJobsOnce } = await import("../../services/notifications/scheduler");
  const general = await runNotificationJobsOnce();
  assert.equal(general.emails.attempted, 0, "ordinary mail cannot hold a short-lived reminder lease");
  const dispatch = () => dispatchPendingNotificationEmails({ scope: "live-reminders", limit: 2 });
  // A failure to re-read the current session must neither send a stale
  // email nor stop this batch or discard the claim's frozen payload.
  const savedBackend = process.env.STUDY_GROUP_STORE;
  try {
    process.env.STUDY_GROUP_STORE = "postgres";
    const failed = await dispatch();
    assert.equal(failed.failed, 2);
    assert.equal(mails.length, before);
  } finally {
    if (savedBackend) process.env.STUDY_GROUP_STORE = savedBackend;
    else delete process.env.STUDY_GROUP_STORE;
  }
  const retry = () => dispatchPendingNotificationEmails({ now: new Date(Date.now() + 120_000) });
  await Promise.all([retry(), retry()]);
  await dispatch();
  assert.deepEqual(mails.slice(before).map((mail) => mail.to).sort(), [owner.email, member.email].sort());
  // The second move is still queued, so the frozen email can only be
  // suppressed by rechecking the session itself.
  await service.editSession({ ...edit, startsAt: minutesFromNow(7) });
  await service.dispatchReschedules();
  await service.editSession({ ...edit, startsAt: minutesFromNow(8) });
  await dispatch();
  assert.equal(mails.length, before + 2, "no mail for the old time while a second move awaits dispatch");
});

test("an old worker released after a second move finishes cannot write stale inbox rows", async () => {
  const owner = await makeUser();
  const member = await makeUser();
  let release!: () => void;
  let entered!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const oldTime = minutesFromNow(5);
  let blocked = 0;
  const slow = serviceFor(undefined, async (input) => {
    if (input.catalogue?.params.session_time === oldTime) {
      if (++blocked === 3) entered();
      await hold;
    }
    await runtime.studyGroupNotify(input);
  });
  const { service, group } = await groupWithMember(owner, member, "Late move", slow);
  await setTemplate("LIVE_SESSION_RESCHEDULED", { enabled: true });
  await setTemplate("LIVE_SESSION_REMINDER", { enabled: true });
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Late reminder",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: member.id, sessionId: session.id });
  const edit = { actorUserId: owner.id, groupId: group.id, sessionId: session.id };
  await service.editSession({ ...edit, startsAt: oldTime });
  const delayed = service.dispatchReschedules();
  await waiting;
  await service.editSession({ ...edit, startsAt: minutesFromNow(40) });
  await service.dispatchReschedules();
  release();
  await delayed;
  assert.equal((await rowsFor(owner.id, "LIVE_SESSION_REMINDER")).length, 0);
  assert.equal((await rowsFor(member.id, "LIVE_SESSION_REMINDER")).length, 0);
  assert.equal((await rowsFor(member.id, "LIVE_SESSION_RESCHEDULED")).length, 1);
});

test("only a proven SMTP setup timeout retries a moved T-10 email after the lease", async () => {
  const owner = await makeUser();
  const member = await makeUser();
  const directory = path.join(isolatedCwd, "data", "knowledge_system", "learning_guide", "study-group");
  const { service, group } = await groupWithMember(owner, member, "Retry mail", serviceFor(directory));
  await setTemplate("LIVE_SESSION_REMINDER", { enabled: true });
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Retry reminder",
    startsAt: minutesFromNow(120), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: member.id, sessionId: session.id });
  const edit = { actorUserId: owner.id, groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(8) };
  await service.editSession(edit);
  await service.dispatchReschedules();
  const { dispatchPendingNotificationEmails } = await import("../../services/notifications/email");
  const before = mails.length;
  const working = nodemailer.createTransport;
  try {
    nodemailer.createTransport = (() => ({
      sendMail: async ({ to }: Mail) => {
        throw Object.assign(new Error("test timeout"), {
          code: "ETIMEDOUT", command: "CONN",
          timeoutType: to === owner.email ? "GREETING_TIMEOUT" : "SOCKET_TIMEOUT",
        });
      },
    })) as unknown as typeof nodemailer.createTransport;
    await dispatchPendingNotificationEmails();
  } finally {
    nodemailer.createTransport = working;
  }
  await dispatchPendingNotificationEmails();
  assert.equal(mails.length, before, "no immediate retry");
  const retry = () => dispatchPendingNotificationEmails({ now: new Date(Date.now() + 120_000) });
  await Promise.all([retry(), retry()]);
  await retry();
  assert.deepEqual(mails.slice(before).map((mail) => mail.to), [owner.email]);
  // Returning to an earlier time is a distinct move, with its own inbox row.
  await service.editSession({ ...edit, startsAt: minutesFromNow(50) });
  await service.dispatchReschedules();
  await service.editSession(edit);
  await service.dispatchReschedules();
  assert.equal((await rowsFor(owner.id, "LIVE_SESSION_REMINDER")).length, 1);
  await service.cancelSession({ actorUserId: owner.id, sessionId: session.id });
});

test("the reminders strip recognises template-routed rows, not only legacy titles", async () => {
  const user = await makeUser();
  const owner = await makeUser();
  const { service, group } = await groupWithMember(owner, user, "Strip group");
  const session = await service.scheduleSession({
    actorUserId: owner.id, groupId: group.id, title: "Strip session",
    startsAt: minutesFromNow(5), durationSeconds: 1800, maxParticipants: 4,
  });
  await service.planToAttend({ actorUserId: user.id, sessionId: session.id });
  await setTemplate("LIVE_SESSION_REMINDER", { enabled: true });
  await service.dispatchDueReminders();

  const data = await store.ensureProductData();
  const row = data.notifications.find((item) => item.userId === user.id && item.templateId === "LIVE_SESSION_REMINDER");
  assert.ok(row, "template-routed reminder row exists");
  const listed = await store.listStudyGroupReminders(user.id, () => true, user.locale);
  assert.ok(listed.some((item) => item.sessionId === session.id), "the strip lists the template-routed reminder");
});

for (const action of ["leave", "unplan", "publish"] as const) {
  test(`${action}: a delayed callback cannot erase or publish over a new booking on the same clock`, async () => {
    const owner = await makeUser(), member = await makeUser();
    const directory = path.join(isolatedCwd, "sg-" + randomUUID());
    const time = new Date();
    const clock = () => time;
    let before!: () => void, resume!: () => void;
    const pending = new Promise<void>(resolve => { before = resolve; });
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const normal = serviceFor(directory, runtime.studyGroupNotify, store.withdrawStudyGroupReminders, clock);
    const slow = serviceFor(directory, async input => {
      if (action === "publish" && input.userId === member.id && input.catalogue?.templateId === "LIVE_SESSION_REMINDER") {
        before(); await blocked;
      }
      await runtime.studyGroupNotify(input);
    }, async event => {
      before(); await blocked;
      return store.withdrawStudyGroupReminders(event);
    }, clock);
    const { group } = await groupWithMember(owner, member, "Race", normal);
    await setTemplate("LIVE_SESSION_BOOKED", { enabled: true });
    await setTemplate("LIVE_SESSION_REMINDER", { enabled: true });
    const session = await normal.scheduleSession({
      actorUserId: owner.id, groupId: group.id, title: "Race session",
      startsAt: minutesFromNow(5), durationSeconds: 1800, maxParticipants: 4,
    });
    const person = { actorUserId: member.id, sessionId: session.id };
    const actor = { actorUserId: member.id, groupId: group.id };
    await normal.planToAttend(person);
    const reminders = () => rowsFor(member.id, "LIVE_SESSION_REMINDER");
    if (action !== "publish") await normal.dispatchDueReminders();
    const old = (await reminders())[0]?.id;
    const task = action === "publish" ? slow.dispatchDueReminders() :
      action === "leave" ? slow.leaveGroup(actor) : slow.cancelAttendance(person);
    let latest: string | undefined;
    try {
      await Promise.race([pending, task.then(() => assert.fail("missing delayed operation"))]);
      if (action === "publish") await normal.cancelAttendance(person);
      if (action === "leave") await normal.joinGroup(actor);
      await normal.planToAttend(person);
      latest = (await reminders()).find(row => row.id !== old)?.id;
      assert.ok(latest);
    } finally { resume(); await task; }
    assert.deepEqual((await reminders()).map(row => row.id), [latest]);
    assert.equal((await rowsFor(owner.id, "LIVE_SESSION_REMINDER")).length, 1);
    assert.equal((await rowsFor(member.id, "LIVE_SESSION_BOOKED")).length, 2);
    assert.equal(mails.filter(mail => mail.to === member.email).length, action === "publish" ? 0 : 1);
    await normal.cancelAttendance(person);
    assert.deepEqual(await reminders(), []);
  });
}
