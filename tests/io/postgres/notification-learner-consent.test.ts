import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { GET } from "@/app/api/my-learning/notifications/route";
import { POST } from "@/app/api/my-learning/notifications/analytics/route";
import { POST as markRead } from "@/app/api/my-learning/notifications/read/route";
import { editProductData } from "@/repositories/productRepository";
import { createSession } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("notification analytics respects current consent and the displayed inbox's owner", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "notice_consent_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1800");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "synthetic-local" });
  const now = new Date().toISOString();
  const viewer = "notice-viewer", other = "notice-other";
  const user = (id: string) => ({ id, nickname: id, locale: "en-GB", status: "active", role: "student",
    passwordHash: null, email: id + "@example.test", emailVerifiedAt: now, createdAt: now } as const);
  const notice = (id: string, userId: string) => ({ id, userId, title: "Synthetic notice", body: "Body",
    category: "course", templateId: "COURSE_NEW_LAUNCH", readAt: null, createdAt: now } as const);
  const root = "http://localhost:3014/api/my-learning/notifications";
  const headersFor = (token: string, consent?: "essential" | "optional") => ({
    origin: "http://localhost:3014",
    cookie: "learning_guide_session=" + token + (consent ? "; lg_analytics_consent=" + consent : ""),
    "content-type": "application/json",
  });
  const events = async () => (await query(`SELECT user_id,event,notification_id FROM notification_interaction_events
    ORDER BY user_id COLLATE "C",event COLLATE "C",notification_id COLLATE "C"`)).rows;

  try {
    await ensureSchema();
    await editProductData(data => {
      data.users.push(user(viewer), user(other));
      data.notifications = [notice("document-moves-owner", viewer), notice("regular", viewer)];
    });
    const { token } = await createSession(viewer);
    const { token: otherToken } = await createSession(other);
    const dispatch = (headers: ReturnType<typeof headersFor>, event: string, notificationId?: string) =>
      POST(new Request(root + "/analytics", { method: "POST", headers,
        body: JSON.stringify({ event, ...(notificationId ? { notificationId } : {}) }) }));
    const readPage = async (headers: ReturnType<typeof headersFor>) => {
      const result = await GET(new Request(root + "?limit=5", { headers }));
      assert.equal(result.status, 200);
      return result.json();
    };

    await t.test("essential preference blocks new analytics but keeps notification reads and writes available", async () => {
      assert.equal((await dispatch(headersFor(token, "optional"), "notification_bell_opened")).status, 204);
      const revoked = headersFor(token, "essential");
      assert.equal((await dispatch(revoked, "notification_item_clicked", "regular")).status, 403);
      assert.equal((await dispatch(headersFor(token), "notification_center_opened")).status, 403);
      assert.equal((await readPage(revoked)).unreadCount, 2);
      const marked = await markRead(new Request(root + "/read", { method: "POST", headers: revoked,
        body: JSON.stringify({ notificationId: "regular", read: true }) }));
      assert.equal(marked.status, 200);
      assert.equal((await readPage(revoked)).unreadCount, 1);
      assert.deepEqual(await events(), [{ user_id: viewer, event: "notification_bell_opened", notification_id: null }]);
    });

    await t.test("a historical notification document controls who can record a click", async () => {
      await query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:notifications','notifications',$1::jsonb)`,
        [JSON.stringify([notice("document-only", viewer), notice("document-moves-owner", other)])]);
      const optedIn = headersFor(token, "optional");
      const optedInOther = headersFor(otherToken, "optional");
      assert.deepEqual((await readPage(optedIn)).items.map((item: { id: string }) => item.id), ["document-only"]);
      assert.deepEqual((await readPage(optedInOther)).items.map((item: { id: string }) => item.id), ["document-moves-owner"]);
      const visible = await dispatch(optedIn, "notification_item_clicked", "document-only");
      const hidden = await dispatch(optedIn, "notification_item_clicked", "document-moves-owner");
      const newOwner = await dispatch(optedInOther, "notification_cta_clicked", "document-moves-owner");
      assert.deepEqual([visible.status, hidden.status, newOwner.status], [204, 400, 204]);
      const clickRows = (await events()).filter(row => row.notification_id !== null);
      assert.deepEqual(clickRows, [
        { user_id: other, event: "notification_cta_clicked", notification_id: "document-moves-owner" },
        { user_id: viewer, event: "notification_item_clicked", notification_id: "document-only" },
      ]);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
