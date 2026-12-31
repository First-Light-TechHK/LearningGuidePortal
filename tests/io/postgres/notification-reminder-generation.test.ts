import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { editProductData } from "@/repositories/productRepository";
import { dispatchPendingNotificationEmails } from "@/services/notifications/email";
import { emitCatalogueNotification } from "@/services/notifications/service";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import type { ProductNotification } from "@/contracts/product";

test("deferred live reminders follow the current move and attendance generation", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "reminder_generation_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1800");
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    SMTP_HOST: "example.test", SMTP_USER: "offline", SMTP_PASS: randomUUID(), SMTP_FROM: "from@example.test",
  });
  const now = new Date();
  const startsAt = new Date(now.getTime() + 5 * 60_000).toISOString();
  const recordedAt = now.toISOString();
  const owner = "reminder-owner", learner = "reminder-learner", peer = "reminder-peer";
  const id = "reminder-session";
  const templateId = "LIVE_SESSION_REMINDER";
  const from = (name: string) => ({
    id: name, nickname: name, email: name + "@example.test", emailVerifiedAt: recordedAt,
    locale: "en-GB", role: "student", status: "active", createdAt: recordedAt, passwordHash: null,
  } as const);
  const move = (id: string) => ({ id, startsAt, movedAt: recordedAt });
  const params = { group_name: "Synthetic Group", session_title: "Synthetic Session", session_time: startsAt,
    session_date: startsAt, session_link: "https://example.test/en-GB/portal/study-groups/sessions/" + id };
  const event = (userId: string, moveId: string, planGeneration: number) => ({
    templateId, userId, sessionId: id, params, moveId, planGeneration, deferReminderEmail: true,
    eventKey: `live-session-reminder:${id}:${userId}:${startsAt}:move:${moveId}`,
  });
  const sendTo: string[] = [];
  const dispatch = () => dispatchPendingNotificationEmails({
    scope: "live-reminders", now: new Date(), appUrl: "https://example.test",
    send: async ({ to }) => ({ messageId: String(sendTo.push(to)) }),
  });
  const row = async (eventKey: string) => (await query<{ payload: ProductNotification & { params?: object; emailClaimedAt?: string } }>(
    "SELECT payload FROM orm_rows WHERE table_name='notifications' AND payload->>'eventKey'=$1", [eventKey])).rows[0]?.payload;
  const setPending = (moveId: string | null) => query("UPDATE live_sessions SET pending_reschedule=$2::jsonb WHERE id=$1",
    [id, moveId ? { id: moveId } : null]);
  const setProductMove = (moveId: string) => editProductData(data => {
    data.studyGroupMoves = { [id]: move(moveId) };
  });

  try {
    await ensureSchema();
    // Standalone M22 excludes producer migration 040. The fixture uses its
    // exact attendance column shape to exercise the staged receiver.
    await query("ALTER TABLE study_group_attendance_intents ADD COLUMN IF NOT EXISTS plan_generation INTEGER NOT NULL DEFAULT 0");
    await query("INSERT INTO study_groups(id,title,course_id,about,host_user_id,status,created_at,updated_at) VALUES ('g','Group','course','',$1,'active',$2,$2)", [owner, recordedAt]);
    await query("INSERT INTO live_sessions(id,group_id,title,starts_at,duration_seconds,max_participants,ai_tutor_enabled,status,created_at,updated_at) VALUES ($1,'g','Session',$2,1800,6,false,'scheduled',$3,$3)", [id, startsAt, recordedAt]);
    for (const userId of [owner, learner, peer]) {
      await query("INSERT INTO study_group_memberships(id,group_id,user_id,role,joined_at) VALUES ($1,'g',$1,$2,$3)", [userId, userId === owner ? "host" : "member", recordedAt]);
      if (userId !== owner) await query("INSERT INTO study_group_attendance_intents(id,session_id,user_id,planned_at,plan_generation) VALUES ($1,$2,$1,$3,1)", [userId, id, recordedAt]);
    }
    await editProductData(data => {
      data.users.push(from(owner), from(learner), from(peer));
      data.studyGroupMoves = { [id]: move("move-a") };
    });

    await t.test("moving away and back to the same time invalidates the previous move before ledger publication", async () => {
      const stale = event(learner, "move-a", 1);
      await setPending("move-a");
      assert.equal((await emitCatalogueNotification(stale)).created, true);
      assert.equal((await row(stale.eventKey))?.planGeneration, 1);
      assert.equal((await row(stale.eventKey))?.moveId, "move-a");
      // Existing frozen notices encoded the move ID in the event key.
      await query("UPDATE orm_rows SET payload=payload-'moveId' WHERE table_name='notifications' AND payload->>'eventKey'=$1", [stale.eventKey]);
      await query("UPDATE live_sessions SET starts_at=$2 WHERE id=$1", [id, new Date(now.getTime() + 8 * 60_000).toISOString()]);
      await query("UPDATE live_sessions SET starts_at=$2,pending_reschedule=$3::jsonb WHERE id=$1", [id, startsAt, { id: "move-b" }]);
      assert.deepEqual(await dispatch(), { attempted: 1, sent: 0, failed: 0, skipped: 1 });
      assert.deepEqual(sendTo, []);
      assert.equal((await row(stale.eventKey))?.params, undefined);
      assert.ok(await row(stale.eventKey));

      const late = event(peer, "move-a", 1);
      assert.equal((await emitCatalogueNotification(late)).created, false);
      assert.equal(await row(late.eventKey), undefined);
      await setProductMove("move-b");
      const fresh = event(learner, "move-b", 1);
      assert.equal((await emitCatalogueNotification(fresh)).created, true);
      await setPending(null);
      // The integrated writer already published the scoped ledger. Verify
      // its actual contents before blocking access to the old snapshot.
      const ledger = await query("SELECT payload FROM orm_rows WHERE table_name='doc:studyGroupMoves' AND id='studyGroupMoves'");
      assert.deepEqual(ledger.rows, [{ payload: { [id]: move("move-b") } }]);
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const results = await Promise.all([dispatch(), dispatch()]);
        assert.equal(results.reduce((sum, result) => sum + result.sent, 0), 1);
      } finally {
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(sendTo, [learner + "@example.test"]);
      assert.equal((await row(fresh.eventKey))?.params, undefined);
      assert.equal((await emitCatalogueNotification(fresh)).created, false);
    });

    await t.test("a new booking does not revive the old email, and the restored card is in-app only", async () => {
      await setProductMove("move-c");
      const stale = event(learner, "move-c", 1);
      const unrelated = event(peer, "move-c", 1);
      assert.equal((await emitCatalogueNotification(stale)).created, true);
      assert.equal((await emitCatalogueNotification(unrelated)).created, true);
      await query("UPDATE study_group_attendance_intents SET cancelled_at=$2 WHERE user_id=$1", [learner, recordedAt]);
      await query("UPDATE study_group_attendance_intents SET cancelled_at=NULL,plan_generation=2 WHERE user_id=$1", [learner]);
      const card = { ...stale, planGeneration: 2, moveId: undefined, deferReminderEmail: false, channels: ["in_app"] as const,
        eventKey: `live-session-reminder:${id}:${learner}:${startsAt}:rebook:2` };
      assert.equal((await emitCatalogueNotification({ ...card, channels: [...card.channels] })).created, true);
      const result = await dispatch();
      assert.deepEqual(result, { attempted: 2, sent: 1, failed: 0, skipped: 1 });
      assert.deepEqual(sendTo, [learner + "@example.test", peer + "@example.test"]);
      assert.equal((await row(stale.eventKey))?.params, undefined);
      assert.equal((await row(card.eventKey))?.planGeneration, 2);
      assert.equal((await row(card.eventKey))?.params, undefined);
    });

    await t.test("a still-scheduled reminder retires its email at the exact start boundary", async cutoff => {
      await setProductMove("move-expiring");
      await setPending("move-expiring");
      const expired = event(learner, "move-expiring", 2);
      assert.equal((await emitCatalogueNotification(expired)).created, true);
      cutoff.mock.method(Date, "now", () => Date.parse(startsAt));
      try {
        assert.deepEqual(await dispatch(), { attempted: 1, sent: 0, failed: 0, skipped: 1 });
        assert.equal((await row(expired.eventKey))?.params, undefined);
        assert.ok(await row(expired.eventKey));
        assert.equal(sendTo.length, 2);
      } finally {
        cutoff.mock.restoreAll();
      }
    });

    await t.test("terminal reminders retire their email only, without consuming another template", async () => {
      await setProductMove("move-d");
      await setPending("move-d");
      const terminal = event(learner, "move-d", 2);
      assert.equal((await emitCatalogueNotification(terminal)).created, true);
      const other = { userId: peer, templateId: "SUB_RENEWAL_REMINDER", eventKey: "unrelated-pending-renewal" };
      await editProductData(data => {
        data.notifications.push({ ...other, id: "unrelated", title: "Renewal", body: "Renewal", createdAt: recordedAt, readAt: null,
          ...{ params: { "keep": true }, emailClaimedAt: recordedAt } });
      });
      const before = await row(other.eventKey);
      await query("UPDATE live_sessions SET status='removed',pending_reschedule=NULL WHERE id=$1", [id]);
      assert.deepEqual(await dispatch(), { attempted: 1, sent: 0, failed: 0, skipped: 1 });
      assert.equal((await row(terminal.eventKey))?.params, undefined);
      assert.ok(await row(terminal.eventKey));
      assert.deepEqual(await row(other.eventKey), before);
      assert.equal(sendTo.length, 2);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
