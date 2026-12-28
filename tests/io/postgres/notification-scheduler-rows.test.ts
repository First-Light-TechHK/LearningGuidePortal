import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { Client } from "pg";
import { POST as postNotificationEvent } from "@/app/api/integration/notifications/events/route";
import { completeMailClaim, mayHavePendingEmail } from "@/repositories/notificationEmailRows";
import type { ProductNotification } from "@/contracts/product";
import { exportProductSnapshot } from "@/repositories/productSnapshotBackup";
import { EmailDeliveryError } from "@/services/emailService";
import { createNotificationInData } from "@/services/notifications/core";
import { dispatchPendingNotificationEmails, sendNotificationEmailForUser } from "@/services/notifications/email";
import { updateTemplate } from "@/services/notifications/service";
import { sampleTemplateParams } from "@/services/notifications/templates";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import {
  runNotificationJobsOnce, runNotificationRetentionJob, runRenewalReminderJob, runSubscriptionExpiryNotificationJob,
} from "@/services/notifications/scheduler";

test("scheduled notification delivery and cleanup operate on covered rows and preserve legacy results", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "notice_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  // The injectable sender still checks that delivery is configured.
  Object.assign(process.env, { SMTP_HOST: "example.test", SMTP_USER: "offline", SMTP_PASS: randomUUID(), SMTP_FROM: "from@example.test" });
  const now = new Date("2026-12-01T03:00:00Z");
  const cutoff = new Date(now.getTime() - 180 * 86400000).toISOString();
  const old = new Date(Date.parse(cutoff) - 1).toISOString();
  const buyer = { id: "learner", nickname: "Learner", locale: "en-GB", status: "active", role: "student",
    passwordHash: null, email: "student@example.test", emailVerifiedAt: old, createdAt: old } as const;
  const subscription = { userId: buyer.id, planId: "epicureanism-pc-6", courseId: "epicureanism", state: "active",
    source: "purchase", validFrom: old, cancelAtPeriodEnd: false } as const;
  const notice = { userId: buyer.id, title: "Reminder", body: "Body", readAt: null, createdAt: cutoff };
  const log = { userId: buyer.id, notificationId: "fresh", occurredAt: cutoff, channel: "in_app", status: "delivered",
    failureReason: null, isTest: false } as const;
  const assertNoNoticeCopies = async () => {
    const { rows } = await query(`SELECT jsonb_array_length(content::jsonb->'notifications') AS notices,
        jsonb_array_length(content::jsonb->'notificationLog') AS logs
      FROM app_files WHERE path='learning_guide/product.json'`);
    assert.deepEqual(rows, [{ notices: 0, logs: 0 }]);
  };
  const readPhysicalInbox = async () => {
    const result = await query<{ payload: ProductNotification }>(`
      SELECT payload FROM orm_rows WHERE table_name='notifications' AND payload->>'userId'=$1
        AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
      ORDER BY study_position NULLS LAST, id COLLATE "C"`, [buyer.id]);
    return result.rows.map(row => row.payload);
  };
  const noFile = async <T>(operation: () => Promise<T>) => {
    await admin.query("BEGIN");
    try {
      await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
      return await operation();
    } finally {
      await admin.query("ROLLBACK");
    }
  };
  try {
    await ensureSchema();
    await editProductData(data => {
      // Establish the first compatible checkpoint, as an upgraded scheduler
      // with an existing legacy job state would on its next ordinary save.
      Reflect.set(data, "notificationJobState", {});
      data.users.push(buyer);
      data.subscriptions.push({ ...subscription, id: "outside", validTo: "2027-01-18T11:00:00+08:00" });
      data.notifications.push({ ...notice, id: "fresh" });
      data.notificationLog = [{ ...log, id: "fresh-log" }];
    });

    await t.test("empty tick and competing cleanups preserve the snapshot and share one day claim", async () => {
      const before = (await query("SELECT xmin::text FROM app_files WHERE path='learning_guide/product.json'")).rows;
      await noFile(async () => {
        const claims = await Promise.all([runNotificationRetentionJob({ now }), runNotificationRetentionJob({ now })]);
        assert.equal(claims.filter(c => c.ran).length, 1);
        const tick = await runNotificationJobsOnce({ now });
        assert.equal(tick.renewal.due, 0);
        assert.equal(tick.expiry.eligible, 0);
        assert.equal(tick.retention.reason, "already_ran");
      });
      assert.deepEqual((await query("SELECT xmin::text FROM app_files WHERE path='learning_guide/product.json'")).rows, before);
      assert.equal(Reflect.get(await readProductData(), "notificationJobState").retentionDay, "2026-12-01");
    });

    await t.test("grace, offset timestamps, D-5 and D-30 retain their original windows and event keys", async () => {
      await editProductData(data => {
        data.subscriptions.push(
          { ...subscription, id: "grace", state: "expired", graceEndsAt: "2026-12-01T10:59:00+08:00", validTo: old },
          { ...subscription, id: "canceled", cancelAtPeriodEnd: true, validTo: "2026-11-30T03:00:00.000Z" },
          { ...subscription, id: "five", validTo: "2026-12-05T16:00:00.000Z" },
          { ...subscription, id: "thirty", validTo: "2026-12-31T23:59:00+08:00" },
        );
      });
      const expiry = await noFile(() => Promise.all([runSubscriptionExpiryNotificationJob({ now }), runSubscriptionExpiryNotificationJob({ now })]));
      assert.equal(expiry.reduce((n, result) => n + result.created, 0), 2);
      await noFile(async () => {
        assert.equal((await runSubscriptionExpiryNotificationJob({ now })).created, 0);
      });
      let sent = 0;
      const send = async () => ({ messageId: String(++sent) });
      const run = () => runRenewalReminderJob({ now, force: true, appUrl: "https://example.test", send });
      const renewal = await noFile(run);
      assert.equal(renewal.created, 2);
      assert.equal(sent, 2);
      assert.equal((await noFile(run)).created, 0);
      assert.equal(sent, 2);
      const inbox = await readPhysicalInbox();
      assert.deepEqual(inbox.map(n => n.templateId), ["SUB_RENEWAL_REMINDER_D30", "SUB_RENEWAL_REMINDER", "SUB_EXPIRED", "SUB_EXPIRED", undefined]);
      assert.deepEqual((await readProductData()).notifications.map(n => n.id), inbox.map(n => n.id));
    });

    await t.test("concurrent deferred dispatch claims one email and consumes its payload once", async () => {
      await editProductData(data => {
        const event = createNotificationInData(data, {
          templateId: "SUB_RENEWAL_REMINDER", userId: buyer.id, eventKey: "scheduled-mail", now: now.toISOString(),
          params: { plan_name: "Study", scope_name: "Study", renewal_date: now.toISOString(), renewal_amount: 1200, user_name: "Learner" },
        });
        assert.ok(event.created);
      });
      let sent = 0;
      const run = () => dispatchPendingNotificationEmails({
        now, scope: "other", appUrl: "https://example.test", send: async () => ({ messageId: String(++sent) }),
      });
      await noFile(async () => {
        const batches = await Promise.all([run(), run()]);
        assert.equal(batches.reduce((n, r) => n + r.attempted, 0), 1);
        assert.equal((await run()).attempted, 0);
      });
      assert.equal(sent, 1);
    });

    await t.test("a late worker cannot consume the replacement worker's lease or frozen params", async () => {
      const previous = new Date(now.getTime() - 11 * 60_000).toISOString();
      await editProductData(data => {
        const event = createNotificationInData(data, {
          templateId: "SUB_RENEWAL_REMINDER", userId: buyer.id, eventKey: "reclaimed", now: previous,
          params: { plan_name: "Study", scope_name: "Study", renewal_date: now.toISOString(), renewal_amount: 1200, user_name: "Learner" },
        });
        assert.ok(event.created);
        Object.assign(data.notifications[0], { emailClaimedAt: previous });
      });
      const current = async () => (await query(
        "SELECT id,payload->>'emailClaimedAt' AS lease,payload ? 'params' AS pending FROM orm_rows WHERE table_name='notifications' AND payload->>'eventKey'='reclaimed'",
      )).rows[0];
      await noFile(async () => {
        const { id } = await current();
        const result = await dispatchPendingNotificationEmails({
          now, scope: "other", appUrl: "https://example.test",
          send: async () => {
            await completeMailClaim(id, previous);
            assert.deepEqual(await current(), { id, lease: now.toISOString(), pending: true });
            return { messageId: "delivered" };
          },
        });
        assert.equal(result.sent, 1);
        assert.deepEqual(await current(), { id, lease: null, pending: false });
      });
    });

    await t.test("a surviving send log and another process's cleanup claim suppress repeat work", async () => {
      await editProductData(data => {
        data.subscriptions.push({ ...subscription, id: "logged", cancelAtPeriodEnd: true, validTo: now.toISOString() });
        data.notificationLog!.push({ ...log, id: "duplicate", eventKey: "logged:SUB_EXPIRED:" + now.toISOString() });
        Reflect.get(data, "notificationJobState").retentionDay = "2026-12-02";
      });
      await noFile(async () => {
        assert.equal((await runSubscriptionExpiryNotificationJob({ now })).created, 0);
        assert.equal((await runNotificationRetentionJob({ now: "2026-12-02T03:00:00Z" })).reason, "already_ran");
      });
    });

    await t.test("cleaning actual old rows keeps the exact boundary and a prior day claim survives compaction", async () => {
      await editProductData(data => {
        data.notifications.push({ ...notice, id: "stale", createdAt: old });
        data.notificationLog!.push({ ...log, id: "stale-log", occurredAt: old });
      });
      await assertNoNoticeCopies();
      const before = await readProductData();
      assert.equal(Reflect.get(before, "notificationJobState").retentionDay, "2026-12-02");
      assert.deepEqual(before.notifications.find(n => n.id === "stale"), { ...notice, id: "stale", createdAt: old });
      assert.deepEqual(before.notificationLog?.find(n => n.id === "stale-log"), { ...log, id: "stale-log", occurredAt: old });
      const result = await noFile(() => runNotificationRetentionJob({ now, force: true }));
      assert.deepEqual(result, { ran: true, notifications: 1, logs: 1 });
      const inbox = await readPhysicalInbox();
      assert.ok(!inbox.some(n => n.id === "stale" || n.userId !== buyer.id));
      const data = await readProductData();
      assert.ok(data.notifications.some(n => n.id === "fresh"));
      assert.ok(!data.notifications.some(n => n.id === "stale"));
      assert.ok(!data.notificationLog?.some(n => n.id === "stale-log"));
      await editProductData(() => undefined);
      await assertNoNoticeCopies();
      const merged = await readProductData();
      assert.deepEqual(merged.notifications.map(n => n.id), data.notifications.map(n => n.id));
      assert.deepEqual(merged.notificationLog?.map(n => n.id), data.notificationLog?.map(n => n.id));
      assert.ok(data.notificationLog?.some(n => n.id === "fresh-log"));
      assert.equal(Reflect.get(data, "notificationJobState").retentionDay, "2026-12-01");
    });

    await t.test("legacy date rollover still uses the JS calendar in the expiry window", async () => {
      await editProductData(data => {
        data.subscriptions.push({ ...subscription, id: "rollover", cancelAtPeriodEnd: true, validTo: "2027-02-29T01:00:00.000Z" });
      });
      const run = () => runSubscriptionExpiryNotificationJob({ now: "2027-03-02T00:15:00.000Z" });
      assert.equal((await noFile(run)).created, 1);
      assert.equal((await noFile(run)).created, 0);
    });

    await t.test("only a confirmed pre-DATA failure is retried, and stale or invalid dates cannot send", async () => {
      const templateId = "SUB_RENEWAL_REMINDER";
      await editProductData(data => {
        for (const eventKey of ["retry-before-data", "outside-delivery-window", "invalid-delivery-date"]) {
          const event = createNotificationInData(data, { templateId, eventKey, userId: buyer.id,
            now: now.toISOString(), params: sampleTemplateParams(templateId) });
          assert.ok(event.created);
          if (eventKey === "outside-delivery-window") event.notification.createdAt = new Date(now.getTime() - 8 * 86400000).toISOString();
          if (eventKey === "invalid-delivery-date") event.notification.createdAt = "invalid";
        }
      });
      let sendCalls = 0;
      const run = (at: Date) => dispatchPendingNotificationEmails({
        now: at, scope: "other", appUrl: "https://example.test",
        send: async () => {
          if (++sendCalls === 1) throw new EmailDeliveryError("connect failed", "provider", true);
          return { messageId: "retry" };
        }
      });
      await noFile(async () => {
        assert.deepEqual(await run(now), { attempted: 1, sent: 0, failed: 1, skipped: 0 });
        assert.equal((await run(new Date(now.getTime() + 599_999))).attempted, 0);
        assert.deepEqual(await run(new Date(now.getTime() + 600_000)), { attempted: 1, sent: 1, failed: 0, skipped: 0 });
        assert.equal((await run(new Date(now.getTime() + 1_200_000))).attempted, 0);
      });
      assert.equal(sendCalls, 2);
      const state = await query(`SELECT payload->>'eventKey' AS event, payload ? 'params' AS pending
        FROM orm_rows WHERE table_name='notifications' AND payload->>'eventKey'=ANY($1::text[])
        ORDER BY (payload->>'eventKey') COLLATE "C"`, [["retry-before-data", "outside-delivery-window", "invalid-delivery-date"]]);
      assert.deepEqual(state.rows, [
        { event: "invalid-delivery-date", pending: true }, { event: "outside-delivery-window", pending: true },
        { event: "retry-before-data", pending: false },
      ]);

      const uncertainKey = "ambiguous-delivery-result";
      await editProductData(data => {
        assert.ok(createNotificationInData(data, { templateId, eventKey: uncertainKey,
          userId: buyer.id, now: now.toISOString(), params: sampleTemplateParams(templateId) }).created);
      });
      const ambiguous = () => dispatchPendingNotificationEmails({ now, scope: "other", appUrl: "https://example.test",
        send: async () => { throw new EmailDeliveryError("acceptance unknown", "provider", false); },
      });
      await noFile(async () => {
        assert.deepEqual(await ambiguous(), { attempted: 1, sent: 0, failed: 1, skipped: 0 });
        assert.equal((await run(new Date(now.getTime() + 600_000))).attempted, 0);
      });
      const uncertain = await query(`SELECT payload ? 'params' AS pending FROM orm_rows
        WHERE table_name='notifications' AND payload->>'eventKey'=$1`, [uncertainKey]);
      assert.deepEqual(uncertain.rows, [{ pending: false }]);
    });

    await t.test("the template email switch cancels only its pending and leased mail without rewriting inbox data", async () => {
      const active = "SUB_RENEWAL_SUCCESS", peer = "SUB_UPGRADE_SUCCESS";
      const toggle = (id: string, value: boolean) => updateTemplate({ id, emailEnabled: value, operator: "test" });
      assert.ok((await noFile(() => toggle(active, true))).ok);
      assert.ok((await noFile(() => toggle(peer, true))).ok);
      const eventKeys = ["cancel-toggle-claimed", "cancel-toggle-pending", "cancel-toggle-peer"];
      await editProductData(data => {
        for (const [index, eventKey] of eventKeys.entries()) {
          const templateId = index === 2 ? peer : active;
          const event = createNotificationInData(data, { templateId, eventKey,
            userId: buyer.id, now: now.toISOString(), params: sampleTemplateParams(templateId) });
          assert.ok(event.created);
          if (index === 0) Object.assign(event.notification, { emailClaimedAt: now.toISOString() });
        }
      });
      const data = async () => (await query<{ id: string; payload: ProductNotification }>(`
        SELECT id,payload FROM orm_rows WHERE table_name='notifications'
          AND payload->>'eventKey'=ANY($1::text[]) ORDER BY payload->>'eventKey' COLLATE "C"`,
      [eventKeys])).rows;
      const initial = await data();
      assert.equal(initial.length, 3);
      assert.ok(initial.every(row => Object.hasOwn(row.payload, "params")));
      let sent = 0;
      const send = async () => ({ messageId: String(++sent) });
      await noFile(async () => {
        assert.ok((await toggle(active, false)).ok);
        const cancelled = await data();
        for (const [index, row] of initial.entries()) {
          if (row.payload.templateId !== active) assert.deepEqual(cancelled[index], row);
          else {
            const expected = { ...row.payload };
            for (const field of ["params", "emailCopy", "emailClaimedAt"]) Reflect.deleteProperty(expected, field);
            assert.deepEqual(cancelled[index], { id: row.id, payload: expected });
          }
        }
        const stale = await sendNotificationEmailForUser({
          userId: buyer.id, templateId: active, params: sampleTemplateParams(active),
          claim: { notificationId: initial[0].id, claimedAt: now.toISOString() }, now, send,
        });
        assert.deepEqual(stale, { ok: false, reason: "duplicate" });
        assert.ok((await toggle(active, true)).ok);
        assert.equal((await dispatchPendingNotificationEmails({ now, scope: "other", appUrl: "https://example.test", send })).sent, 1);
        assert.equal((await dispatchPendingNotificationEmails({ now, scope: "other", appUrl: "https://example.test", send })).attempted, 0);
      });
      assert.equal(sent, 1);
    });

    await t.test("an empty queue can skip legacy hydration only with certified notification coverage", async () => {
      await query("UPDATE product_row_state SET notice_rows=false");
      try {
        assert.equal(await mayHavePendingEmail("live-reminders"), true);
      } finally {
        await query("UPDATE product_row_state SET notice_rows=true");
      }
      assert.equal(await mayHavePendingEmail("live-reminders"), false);
    });

    await t.test("the integration endpoint records one effect per event and recipient without reading the snapshot", async () => {
      const peer = { ...buyer, id: "learner-peer", email: "peer@example.test" };
      const inactive = { ...buyer, id: "learner-inactive", email: "inactive@example.test", deactivatedAt: old };
      await editProductData(data => { data.users.push(peer, inactive); });
      process.env.NOTIFICATIONS_SERVICE_TOKEN = randomUUID();
      const template = "COURSE_NEW_LAUNCH";
      const eventKey = "scoped-course-launch";
      const params = sampleTemplateParams(template);
      const dispatch = async (userId: string, values: Record<string, unknown> = params, key = eventKey, token = process.env.NOTIFICATIONS_SERVICE_TOKEN) => {
        const response = await postNotificationEvent(new Request("https://portal.example.test/api/integration/notifications/events", {
          method: "POST",
          body: JSON.stringify({ eventType: template, userId, eventKey: key, params: values }),
          headers: { "x-notifications-token": token ?? "" },
        }));
        return { status: response.status, body: await response.json() };
      };
      await noFile(async () => {
        assert.equal((await dispatch(buyer.id, params, eventKey, "")).status, 401);
        const responses = await Promise.all([dispatch(buyer.id), dispatch(buyer.id)]);
        assert.deepEqual(responses.map(response => response.status), [200, 200]);
        assert.equal(responses.filter(response => response.body.created === true).length, 1);
        assert.equal(responses.filter(response => response.body.reason === "duplicate").length, 1);
        assert.equal((await dispatch(peer.id)).body.created, true);
        assert.equal((await dispatch(inactive.id)).status, 404);
        assert.equal((await dispatch("learner-missing")).status, 404);
        assert.equal((await dispatch(peer.id, {}, "missing-launch-data")).body.reason, "missing_data");
        assert.equal((await dispatch(peer.id, params, "missing-launch-data")).body.reason, "duplicate");
      });

      const stored = await query(`SELECT payload->>'userId' AS "userId", payload->>'eventKey' AS "event",
          table_name AS collection, payload->>'failureReason' AS failure
        FROM orm_rows WHERE table_name IN ('notifications','notificationLog') AND payload->>'eventKey'=ANY($1::text[])
        ORDER BY table_name, (payload->>'eventKey') COLLATE "C", (payload->>'userId') COLLATE "C"`,
      [[eventKey, "missing-launch-data"]]);
      assert.deepEqual(stored.rows, [
        { userId: peer.id, event: "missing-launch-data", collection: "notificationLog", failure: "missing data" },
        { userId: buyer.id, event: eventKey, collection: "notificationLog", failure: null },
        { userId: peer.id, event: eventKey, collection: "notificationLog", failure: null },
        { userId: buyer.id, event: eventKey, collection: "notifications", failure: null },
        { userId: peer.id, event: eventKey, collection: "notifications", failure: null },
      ]);
    });

    await t.test("logical recovery materializes the known scheduler state and refuses unknown documents", async () => {
      const target = "notice_restored_" + randomUUID().replaceAll("-", "");
      const dir = await mkdtemp(join(tmpdir(), "notice-backup-"));
      const file = join(dir, "product.json");
      const [state] = (await query(`SELECT payload FROM orm_rows
        WHERE table_name='doc:notificationJobState' AND id='notificationJobState'`)).rows;
      assert.ok(state?.payload.retentionDay);
      const cli = async (connection: URL, ...args: string[]) => promisify(execFile)(process.execPath,
        ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
        { env: { ...process.env, DATABASE_URL: connection.toString() }, timeout: 30_000 });
      try {
        await admin.query("CREATE SCHEMA " + target);
        await admin.query("BEGIN");
        try {
          await admin.query("SET LOCAL search_path TO " + target);
          await admin.query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
          await admin.query("COMMIT");
        } catch (error) {
          await admin.query("ROLLBACK");
          throw error;
        }
        const destination = new URL(db);
        destination.searchParams.set("options", "-c search_path=" + target);
        await cli(scoped, "export", file);
        const digest = createHash("sha256").update(await readFile(file)).digest("hex");
        await cli(destination, "restore", file, digest, "--empty-only");
        const restored = await admin.query(`SELECT payload FROM ${target}.orm_rows
          WHERE table_name='doc:notificationJobState' AND id='notificationJobState'`);
        assert.deepEqual(restored.rows, [state]);
        await cli(destination, "verify", file, digest);

        await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:unknownNoticeDocument','unknownNoticeDocument','{}')");
        try {
          await assert.rejects(exportProductSnapshot(), /full PostgreSQL backup/);
        } finally {
          await query("DELETE FROM orm_rows WHERE table_name='doc:unknownNoticeDocument' AND id='unknownNoticeDocument'");
        }
      } finally {
        await admin.query("DROP SCHEMA IF EXISTS " + target + " CASCADE");
        await rm(dir, { recursive: true, force: true });
      }
    });

    await t.test("a replacement legacy document still owns the subscription list", async () => {
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:subscriptions','subscriptions',$1::jsonb)",
        [JSON.stringify([{ ...subscription, id: "older", state: "grace", validTo: now.toISOString() }])]);
      assert.deepEqual((await readProductData()).subscriptions.map(sub => sub.id), ["older"]);
      assert.equal((await runSubscriptionExpiryNotificationJob({ now })).created, 1);
      assert.deepEqual((await readProductData()).subscriptions.map(sub => sub.id), ["older"]);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
