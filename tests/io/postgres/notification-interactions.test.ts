import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

const origin = "http://localhost:3000";

test("notification analytics uses isolated PostgreSQL accounts and events", async t => {
  const db = process.env.NOTIFICATION_QA_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(db, "provide a local PostgreSQL test database");
  const original = { ...process.env };
  const schema = "notice_analytics_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  // The legacy write below runs product triggers that resolve table names
  // through the same search path as the application connection.
  await control.query("SET search_path TO " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=1500 -c default_transaction_isolation=repeatable\\ read`);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });
  try {
    const { editProductData } = await import("@/repositories/productRepository");
    const { recordInteraction, interactionUser, resetInteractionRateForTests } = await import("@/services/notifications/interactions");
    const { POST: analytics } = await import("@/app/api/my-learning/notifications/analytics/route");
    const user = { id: "owner", locale: "en-GB" } as const;
    const viewer = { id: "viewer", locale: "en-GB" } as const;
    const disabled = { id: "disabled", locale: "en-GB" } as const;
    const token = randomUUID(), disabledToken = randomUUID();
    const now = new Date().toISOString();
    await ensureSchema();
    await editProductData(data => {
      for (const account of [user, viewer, disabled]) {
        data.users.push({ ...account, nickname: account.id, role: "student", status: account === disabled ? "disabled" : "active",
          passwordHash: null, email: `${account.id}@example.test`, emailVerifiedAt: now, createdAt: now });
      }
      for (const [account, sessionToken] of [[viewer, token], [disabled, disabledToken]] as const) {
        data.sessions.push({ id: `${account.id}-session`, userId: account.id, createdAt: now, expiresAt: "2099-01-01T00:00:00.000Z",
          tokenHash: createHash("sha256").update(sessionToken).digest("hex") });
      }
      data.notifications.push({ id: "item", userId: user.id, category: "course", language: "en", templateId: "T",
        title: "Private notice", body: "Analytics fixture", readAt: null, createdAt: now });
    });

    await t.test("append checks ownership and throttling without waiting for the product write lock", async () => {
      await control.query("BEGIN");
      try {
        await control.query("SELECT pg_advisory_xact_lock(719301,1)");
        const click = { event: "notification_item_clicked", notificationId: "item" } as const;
        assert.equal(await recordInteraction(user, click), true);
        await assert.rejects(() => recordInteraction(viewer, click), { message: "invalid" });
        resetInteractionRateForTests();
        const results = await Promise.all(Array.from({ length: 31 }, () => recordInteraction(user, { event: "notification_bell_opened" })));
        assert.equal(results.filter(Boolean).length, 29);
        const events = await control.query(`SELECT event, notification_id, template_id FROM ${schema}.notification_interaction_events WHERE user_id=$1`, [user.id]);
        assert.equal(events.rowCount, 30);
        resetInteractionRateForTests();
        // A different process can have an empty local bucket. The DB quota
        // must still apply to both standalone actions and item validation.
        assert.equal(await recordInteraction(user, click), false);
        assert.equal(await recordInteraction(user, { event: "notification_filter_changed" }), false);
        assert.deepEqual(events.rows.filter(row => row.notification_id === "item"),
          [{ event: "notification_item_clicked", notification_id: "item", template_id: "T" }]);
      } finally {
        await control.query("ROLLBACK");
      }
    });

    await t.test("session lookup uses certified rows and rejects disabled users after coverage is lost", async () => {
      const coverage = await control.query(`SELECT auth_ready FROM ${schema}.product_row_state WHERE singleton`);
      assert.deepEqual(coverage.rows, [{ auth_ready: true }]);
      const append = () => analytics(new Request(origin + "/api/my-learning/notifications/analytics", {
        method: "POST", headers: { origin, host: "localhost:3000", cookie: "learning_guide_session=" + token + "; lg_analytics_consent=optional",
          "content-type": "application/json" },
        body: JSON.stringify({ event: "notification_bell_opened" }),
      }));
      await control.query("BEGIN");
      try {
        await control.query("SET LOCAL lock_timeout = '1500ms'");
        await control.query(`LOCK TABLE ${schema}.app_files, ${schema}.orm_rows IN ACCESS EXCLUSIVE MODE`);
        assert.equal((await interactionUser(token))?.id, viewer.id);
        assert.equal(await interactionUser("not-a-session"), null);
        assert.equal(await interactionUser(disabledToken), null);
      } finally {
        await control.query("ROLLBACK");
      }
      assert.equal((await append()).status, 204);

      await control.query(`DELETE FROM ${schema}.product_row_state`);
      assert.equal((await interactionUser(token))?.id, viewer.id);
      await control.query(`UPDATE ${schema}.orm_rows SET payload=jsonb_set(payload,'{status}', '"disabled"')
        WHERE table_name='users' AND id=$1`, [viewer.id]);
      assert.equal(await interactionUser(token), null);
      assert.equal((await append()).status, 401);
      const events = await control.query(`SELECT event FROM ${schema}.notification_interaction_events WHERE user_id=$1`, [viewer.id]);
      assert.deepEqual(events.rows, [{ event: "notification_bell_opened" }]);
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
