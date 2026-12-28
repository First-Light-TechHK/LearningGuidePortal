import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createReminderListReader } from "@/modules/group-study/runtime";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { notificationEmailRow } from "@/services/notifications/core";
import { dispatchPendingNotificationEmails } from "@/services/notifications/email";
import { listLearnerNotifications, unreadNotificationCount } from "@/services/notifications/service";
import { seedGroupAndSession, studyGroupRepository } from "./harness";

test("the reminder strip reads only this learner's notices and current scheduled rooms", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "notices_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const repository = studyGroupRepository();
    const read = createReminderListReader(repository);
    const createdAt = new Date().toISOString();
    const startsAt = new Date(Date.now() + 300_000).toISOString();
    for (const sessionId of ["first", "second", "third"]) {
      await seedGroupAndSession(repository, { sessionId, maxParticipants: 3, status: "scheduled" });
    }
    await repository.update(store => {
      for (const session of store.sessions) session.startsAt = startsAt;
      store.reminders.push({ id: "old", userId: "host", sessionId: "third", sentAt: createdAt });
    });
    await editProductData(data => {
      data.users.push({ id: "host", nickname: "Host", locale: "zh-CN", email: "host@example.test",
        emailVerifiedAt: createdAt, createdAt, passwordHash: null, role: "student", status: "active" });
      const base = { userId: "host", title: "Live Session reminder", createdAt, readAt: null };
      data.notifications.push(
        { ...base, id: "z", sessionId: "first", body: "moved", title: "Live Session rescheduled" },
        { ...base, id: "x", sessionId: "first", body: "current", title: "custom", templateId: "LIVE_SESSION_REMINDER" },
        { ...base, id: "y", sessionId: "first", body: "older" },
        { ...base, id: "a", sessionId: "second", body: "second", title: "直播课提醒" },
        { ...base, id: "b", body: "Session starts in 10 minutes." },
        { ...base, id: "d", category: "study_group", body: "visible", readAt: createdAt },
        { ...base, id: "e", templateId: "SUB_SUCCESS", language: "en", body: "subscription" },
        { ...base, id: "k", category: "support", body: "test", isTest: true },
        { ...base, id: "m", category: "announcement", body: "withdrawn", withdrawnAt: createdAt },
        { ...base, id: "f", userId: "other", sessionId: "third", body: "foreign" }
      );
    });
    let externalSends = 0;
    const dispatch = (scope?: "live-reminders" | "other") => dispatchPendingNotificationEmails({
      scope, send: async () => { externalSends += 1; return {}; }
    });
    await admin.query("BEGIN");
    try {
      await admin.query(`LOCK TABLE ${schema}.app_files, ${schema}.study_group_outbox IN ACCESS EXCLUSIVE MODE`);
      for (const scope of ["live-reminders", "other", undefined] as const) {
        assert.deepEqual(await dispatch(scope), { attempted: 0, failed: 0, sent: 0, skipped: 0 });
      }
      const inbox = await listLearnerNotifications("host", { limit: 2 });
      assert.deepEqual(inbox.items.map(item => item.id), ["x", "k"]);
      assert.equal(inbox.unreadCount, 2);
      assert.equal(inbox.total, 4);
      assert.equal(inbox.items[0].language, "zh");
      assert.equal(await unreadNotificationCount("host"), 2);
      assert.equal(await unreadNotificationCount("other"), 0);
      const page = await listLearnerNotifications("host", { limit: 2, cursor: inbox.nextCursor, language: "en" });
      assert.deepEqual(page.items.map(item => item.id), ["e", "d"]);
      assert.deepEqual((await listLearnerNotifications("host", { filter: "unread" })).items.map(item => item.id), ["x", "e"]);
      assert.deepEqual((await read("host")).map(item => item.body), ["current", "second", "Session starts in 10 minutes."]);
      assert.deepEqual(await read("other"), []);
      await query("UPDATE live_sessions SET status='removed' WHERE id='first'");
      assert.deepEqual((await read("host")).map(item => item.body), ["second", "Session starts in 10 minutes."]);
    } finally {
      await admin.query("ROLLBACK");
    }
    // A removed room and an absent account still reach the normal delivery
    // checks once a frozen job exists. Neither job may reach a transport.
    await editProductData(data => {
      const live = data.notifications.find(row => row.id === "x")!;
      notificationEmailRow(live).params = { session_time: startsAt };
      const other = data.notifications.find(row => row.id === "f")!;
      other.templateId = "SUB_RENEWAL_FAILED";
      notificationEmailRow(other).params = {};
    });
    const skipped = { attempted: 1, skipped: 1, sent: 0, failed: 0 };
    assert.deepEqual(await dispatch("live-reminders"), skipped);
    assert.deepEqual(await dispatch("other"), skipped);
    assert.equal((await dispatch()).attempted, 0, "a consumed or leased job is not sent twice");
    assert.equal(externalSends, 0);
    await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:notifications','notifications','[]')");
    assert.deepEqual(await read("host"), []);
    assert.equal((await listLearnerNotifications("host")).total, 0);
    assert.equal(await unreadNotificationCount("host"), 0);
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
