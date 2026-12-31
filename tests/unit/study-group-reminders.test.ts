// BUG-0109: the portal reminders strip ("view=reminders") must only carry
// currently valid T-10 reminders, and cancelling actions must withdraw the
// pending reminder rows from storage (read-side filter is the backstop).
// The harness wires the real productStore notification storage, the real file
// repository and the real validity rule from the module runtime, so the test
// exercises the server chain exactly as the API route composes it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { createStudyGroupRepository, type StudyGroupRepository } from "../../modules/group-study/repository";
import { createStudyGroupService, type StudyGroupService } from "../../modules/group-study/service";
import { studyGroupReminderNotificationStillValid } from "../../modules/group-study/runtime";
import {
  editProductData,
  listStudyGroupReminders,
  readProductAggregate,
  recordUserNotification,
  withdrawStudyGroupReminders
} from "../../services/productStore";

const cwd = process.cwd();
const env = { ...process.env };
let directory = "";
let repository: StudyGroupRepository;
let service: StudyGroupService;

function minutesFromNow(minutes: number) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function buildService() {
  repository = createStudyGroupRepository(path.join(directory, "sg"));
  return createStudyGroupService({
    repository,
    now: () => new Date(),
    hasCourseAccess: async () => true,
    courseSummary: async (courseId) => ({ id: courseId, title: "German History", slug: "german-history" }),
    accessibleCourses: async () => [],
    userProfile: async (userId) => ({ id: userId, displayName: userId, email: `${userId}@example.test`, locale: "en-GB" }),
    notify: async (input) => {
      await recordUserNotification(input.userId, input.title, input.body, input.sessionId);
    },
    listReminders: async (userId) => {
      const store = await repository.read();
      return listStudyGroupReminders(userId, (item) => studyGroupReminderNotificationStillValid(store, userId, item));
    },
    sendMail: async () => undefined,
    withdrawReminders: async (input) => {
      await withdrawStudyGroupReminders(input);
    },
    liveKit: { apiKey: "", apiSecret: "", url: "" },
    tokenLogKey: () => null
  });
}

async function schedule(serviceUnderTest: StudyGroupService, groupId: string, title: string, startMinutes: number) {
  return serviceUnderTest.scheduleSession({
    actorUserId: "host",
    groupId,
    title,
    startsAt: minutesFromNow(startMinutes),
    durationSeconds: 1800,
    maxParticipants: 4
  });
}

async function linkedReminders(userId: string, sessionId: string) {
  const stored = await readProductAggregate();
  return stored.notifications.filter((item) => item.userId === userId && item.title === "Live Session reminder" && item.sessionId === sessionId);
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-study-group-reminders-"));
  process.chdir(directory);
  process.env.APP_ENV = "DEV";
  process.env.STORAGE_BACKEND = "local";
  delete process.env.DATABASE_URL;
  delete process.env.STUDY_GROUP_STORE;
  delete process.env.LIVEKIT_PROJECTS_JSON;
  delete process.env.LIVEKIT_FAKE_GATEWAY;
});

beforeEach(async () => {
  await rm(path.join(directory, "data"), { recursive: true, force: true });
  await rm(path.join(directory, "sg"), { recursive: true, force: true });
  service = buildService();
});

after(async () => {
  process.chdir(cwd);
  process.env = env;
  await rm(directory, { recursive: true, force: true });
});

test("three reminders become one after cancelling and completing two of the sessions", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Reminder group", courseId: "course-1", about: "About the reminders." });
  const first = await schedule(service, group.id, "Session one", 5);
  const second = await schedule(service, group.id, "Session two", 6);
  const third = await schedule(service, group.id, "Session three", 7);
  await service.dispatchDueReminders();

  const view = () => service.listReminders("host");
  assert.equal((await view()).length, 3);

  // Cancelling the second Session withdraws its pending reminder row (storage
  // honesty) and the remaining ones still resolve to their Sessions.
  await service.cancelSession({ actorUserId: "host", sessionId: second.id });
  const afterCancel = await view();
  assert.equal(afterCancel.length, 2);
  assert.equal(afterCancel.some((item) => item.body.includes("Session two")), false);
  assert.deepEqual(await linkedReminders("host", second.id), []);
  assert.equal((await linkedReminders("host", first.id)).length, 1);

  // Completing the third Session has no cancelling action, so nothing is
  // withdrawn; the read-side validity filter must drop it as a backstop.
  await service.enterSession({ actorUserId: "host", sessionId: third.id, requestedAt: new Date().toISOString() });
  await service.startSession({ actorUserId: "host", sessionId: third.id });
  await service.leaveSession({ actorUserId: "host", sessionId: third.id });
  assert.equal((await linkedReminders("host", third.id)).length, 1);
  const remaining = await view();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].body, 'Session one in the Study Group "Reminder group" starts in 5 minutes.');
});

test("cancelling the Study Group withdraws its sessions' reminders and hides the cancellation notice", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Cancelled group", courseId: "course-1", about: "About the cancel." });
  await service.joinGroup({ actorUserId: "member", groupId: group.id });
  const session = await schedule(service, group.id, "Doomed session", 5);
  await service.planToAttend({ actorUserId: "member", sessionId: session.id });
  await service.dispatchDueReminders();
  assert.equal((await service.listReminders("host")).length, 1);
  assert.equal((await service.listReminders("member")).length, 1);

  await service.cancelGroup({ actorUserId: "host", groupId: group.id });
  assert.deepEqual(await service.listReminders("host"), []);
  assert.deepEqual(await service.listReminders("member"), []);
  assert.deepEqual(await linkedReminders("host", session.id), []);
  assert.deepEqual(await linkedReminders("member", session.id), []);
  // The cancellation notice is recorded for members but never surfaces as a reminder.
  const stored = await readProductAggregate();
  assert.equal(stored.notifications.some((item) => item.userId === "member" && item.title === "Study Group cancelled"), true);
});

test("leaving the group withdraws only the leaver's reminders", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Leaving group", courseId: "course-1", about: "About the leave." });
  await service.joinGroup({ actorUserId: "member", groupId: group.id });
  const session = await schedule(service, group.id, "Leave session", 5);
  await service.planToAttend({ actorUserId: "member", sessionId: session.id });
  await service.dispatchDueReminders();
  assert.equal((await service.listReminders("member")).length, 1);

  await service.leaveGroup({ actorUserId: "member", groupId: group.id });
  assert.deepEqual(await service.listReminders("member"), []);
  assert.deepEqual(await linkedReminders("member", session.id), []);
  assert.equal((await linkedReminders("host", session.id)).length, 1);
  assert.equal((await service.listReminders("host")).length, 1);
});

test("cancelling attendance withdraws that member's reminder for the session", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Attendance group", courseId: "course-1", about: "About the attendance." });
  await service.joinGroup({ actorUserId: "member", groupId: group.id });
  const session = await schedule(service, group.id, "Attendance session", 5);
  await service.planToAttend({ actorUserId: "member", sessionId: session.id });
  await service.dispatchDueReminders();
  assert.equal((await service.listReminders("member")).length, 1);

  await service.cancelAttendance({ actorUserId: "member", sessionId: session.id });
  assert.deepEqual(await service.listReminders("member"), []);
  assert.deepEqual(await linkedReminders("member", session.id), []);
  assert.equal((await linkedReminders("host", session.id)).length, 1);
});

test("the view hides legacy, foreign, rescheduled and started reminders", async () => {
  await recordUserNotification("host", "Live Session reminder", "Legacy starts in 10 minutes.");
  await recordUserNotification("host", "Order receipt", "Not a reminder.");

  const group = await service.createGroup({ actorUserId: "host", title: "Validity group", courseId: "course-1", about: "About the validity." });
  const session = await schedule(service, group.id, "Rescheduled", 5);
  await service.dispatchDueReminders();
  const view = () => service.listReminders("host");
  assert.equal((await view()).some((item) => item.body === 'Rescheduled in the Study Group "Validity group" starts in 5 minutes.'), true);
  assert.equal((await view()).some((item) => item.body === "Legacy starts in 10 minutes."), false);
  assert.equal((await view()).some((item) => item.body === "Not a reminder."), false);

  // Moving the Start Time withdraws the reminder for the old time (QA
  // 2026-10-19 N9); the new time gets its own when its window opens.
  await service.editSession({ actorUserId: "host", groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(180) });
  await service.dispatchReschedules();
  assert.deepEqual(await view(), []);
  assert.deepEqual(await linkedReminders("host", session.id), []);

  // Once the Session starts, the reminder stops being a pending prompt.
  const open = await schedule(service, group.id, "Starting now", 5);
  await service.dispatchDueReminders();
  assert.equal((await view()).some((item) => item.body === 'Starting now in the Study Group "Validity group" starts in 5 minutes.'), true);
  await service.enterSession({ actorUserId: "host", sessionId: open.id, requestedAt: new Date().toISOString() });
  await service.startSession({ actorUserId: "host", sessionId: open.id });
  assert.equal((await view()).some((item) => item.body === 'Starting now in the Study Group "Validity group" starts in 5 minutes.'), false);
});

test("a pre-linkage reminder keeps showing while its session is still pending", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Legacy group", courseId: "course-1", about: "About the legacy." });
  const session = await schedule(service, group.id, "Legacy session", 5);
  // Reproduce the pre-BUG-0109 shape that existing environments carry: the
  // dispatch's reminder row exists, but the notification predates the
  // sessionId linkage, so the row is resolved through the session title in
  // the body (both recorded copy variants).
  await repository.update((store) => {
    store.reminders.push({ id: "legacy-reminder-row", sessionId: session.id, userId: "host", sentAt: new Date().toISOString() });
  });
  await recordUserNotification("host", "Live Session reminder", "Legacy session starts in 10 minutes.");
  await recordUserNotification("host", "Live Session reminder", "Legacy session 将在 10 分钟后开始。");
  const shown = await service.listReminders("host");
  assert.equal(shown.some((item) => item.body === "Legacy session starts in 10 minutes."), true);
  assert.equal(shown.some((item) => item.body === "Legacy session 将在 10 分钟后开始。"), true);
  // Cancelling the Session hides the resolved reminder through the read-side
  // filter: a pre-linkage row has no sessionId the withdrawal could match.
  await service.cancelSession({ actorUserId: "host", sessionId: session.id });
  assert.deepEqual(await service.listReminders("host"), []);
});


test("r3 server 7a: a reschedule withdraws only the reminders sent before the move", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Moved group", courseId: "course-1", about: "About the move." });
  const session = await schedule(service, group.id, "Moved twice", 5);
  await service.dispatchDueReminders();
  const before = await linkedReminders("host", session.id);
  assert.equal(before.length, 1);
  const movedAt = new Date(Date.now() + 1).toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await recordUserNotification("host", "Live Session reminder", "Moved twice, sent for the new time.", session.id);
  await withdrawStudyGroupReminders({ sessionIds: [session.id], sentBefore: movedAt });
  assert.deepEqual((await linkedReminders("host", session.id)).map((item) => item.body), ["Moved twice, sent for the new time."]);
});

test("r3 server 7d: a reminder sent for an earlier Start Time is stale even when its withdrawal failed", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Stale group", courseId: "course-1", about: "About the stale reminder." });
  const session = await schedule(service, group.id, "Moved in the window", 5);
  const store = await repository.read();
  const item = (createdAt: string) => ({ body: "Moved in the window starts in 9 minutes.", sessionId: session.id, createdAt });
  // The current Start Time's window opened five minutes ago.
  assert.equal(studyGroupReminderNotificationStillValid(store, "host", item(minutesFromNow(-2))), true);
  assert.equal(studyGroupReminderNotificationStillValid(store, "host", item(minutesFromNow(-20))), false, "sent before this Start Time's window: for an earlier time");
});

// FAQ grounding check 2026-11-02: a moved Start Time stored an in-site
// "Live Session rescheduled" notice nobody could open (no inbox, and the
// strip showed reminders only). It is now linked to its Session and shown in
// the strip until the Session starts, to members who still plan to attend.
test("a moved Start Time shows its notice in the strip until the member stops planning to attend", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Moved group", courseId: "course-1", about: "About the move." });
  await service.joinGroup({ actorUserId: "member", groupId: group.id });
  const session = await schedule(service, group.id, "Moved session", 120);
  await service.planToAttend({ actorUserId: "member", sessionId: session.id });
  assert.deepEqual(await service.listReminders("member"), []);

  await service.editSession({ actorUserId: "host", groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(240) });
  await service.dispatchReschedules();
  const shown = await service.listReminders("member");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].kind, "rescheduled");
  assert.equal(shown[0].sessionId, session.id);
  assert.equal(shown[0].body, "The Start Time of Moved session has changed. Open the Study Group to see the new time.");
  // The Host who moved it is not told.
  assert.deepEqual(await service.listReminders("host"), []);

  // A second move: still one row for the Session (the newest).
  await service.editSession({ actorUserId: "host", groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(300) });
  await service.dispatchReschedules();
  assert.equal((await service.listReminders("member")).length, 1);

  await service.cancelAttendance({ actorUserId: "member", sessionId: session.id });
  assert.deepEqual(await service.listReminders("member"), []);
});

// N9-a / M10-a (SG E2E 2026-11-06): a move inside the reminder window sends the
// T-10 reminder for the new time and then the moved notice, so the notice is
// the newer row. The member must still see the reminder with the minutes left,
// not the notice.
test("a move inside the reminder window shows the new reminder, not the moved notice", async () => {
  const group = await service.createGroup({ actorUserId: "host", title: "Window group", courseId: "course-1", about: "About the window." });
  await service.joinGroup({ actorUserId: "member", groupId: group.id });
  const session = await schedule(service, group.id, "Window session", 6);
  await service.planToAttend({ actorUserId: "member", sessionId: session.id });
  await service.dispatchDueReminders();
  assert.match((await service.listReminders("member"))[0]?.body ?? "", /starts in [56] minutes\.$/);

  await service.editSession({ actorUserId: "host", groupId: group.id, sessionId: session.id, startsAt: minutesFromNow(9) });
  await service.dispatchReschedules();
  const shown = await service.listReminders("member");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].kind, undefined, "the reminder, not the moved notice");
  assert.match(shown[0].body, /^Window session in the Study Group "Window group" starts in [89] minutes\.$/);
});

test("a rescheduled notice stops showing once the Session has started or ended", async () => {
  const store = {
    sessions: [{ id: "s1", groupId: "g1", status: "scheduled", startsAt: new Date(Date.now() - 60_000).toISOString() }],
    groups: [{ id: "g1", status: "active", hostUserId: "host" }],
    memberships: [{ groupId: "g1", userId: "member", leftAt: null }],
    intents: [{ sessionId: "s1", userId: "member", cancelledAt: null }],
    reminders: []
  } as never;
  const item = { body: "x", sessionId: "s1", kind: "rescheduled" as const };
  assert.equal(studyGroupReminderNotificationStillValid(store, "member", item), false, "past its Start Time");
  assert.equal(studyGroupReminderNotificationStillValid(store, "member", item, Date.now() - 120_000), true, "before its Start Time");
});

test("reminder type follows the template even if an operator reuses the other type's title", async () => {
  const kinds = [
    ["LIVE_SESSION_BOOKED", "Live Session reminder"],
    ["LIVE_SESSION_BOOKED", "直播课时间已更改"],
    ["LIVE_SESSION_CANCELLED", "直播课提醒"],
    ["LIVE_SESSION_REMINDER", "Live Session rescheduled"],
    ["LIVE_SESSION_RESCHEDULED", "直播课提醒"],
    [undefined, "Live Session reminder"],
    [undefined, "直播课提醒"],
    [undefined, "Live Session rescheduled"],
    [undefined, "直播课时间已更改"],
    [undefined, "Custom notice"],
  ] as const;
  const cards = kinds.map(([templateId, title], i) => ({
    id: String(i), sessionId: "session-" + i, userId: "reader", body: String(i), title, templateId,
    readAt: null, createdAt: new Date().toISOString(),
  }));
  await editProductData(data => { data.notifications = cards; });
  const matches = async () => {
    const result: string[] = [];
    await listStudyGroupReminders("reader", item => {
      result.push(item.body + ":" + item.kind);
      return false;
    });
    return result;
  };
  assert.deepEqual(await matches(), ["3:reminder", "4:rescheduled", "5:reminder", "6:reminder", "7:rescheduled", "8:rescheduled"]);
  const request = { userId: "reader", sessionIds: cards.map(item => item.sessionId) };
  assert.equal(await withdrawStudyGroupReminders(request), 6);
  assert.equal(await withdrawStudyGroupReminders(request), 0);
  assert.deepEqual((await readProductAggregate()).notifications.map(n => n.id), ["0", "1", "2", "9"]);
  assert.deepEqual(await matches(), []);
});
