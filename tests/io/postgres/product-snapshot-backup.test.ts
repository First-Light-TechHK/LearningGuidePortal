import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { editProductData, readPersistedProductSnapshot, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import type { ProductData } from "@/contracts/product";
import { claimMailRows } from "@/repositories/notificationEmailRows";
import { createNotificationInData, notificationEmailRow } from "@/services/notifications/core";
import { sampleTemplateParams } from "@/services/notifications/templates";
import { runNotificationRetentionJob, type NotificationJobState } from "@/services/notifications/scheduler";

test("product.json backup and empty-target restore preserve current notifications, private state and ordering", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const dir = await mkdtemp(join(tmpdir(), "product-backup-"));
  const file = join(dir, "product.json");
  const source = "backup_" + randomUUID().replaceAll("-", "");
  const target = "restored_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  const url = (schema: string) => {
    const scoped = new URL(db);
    scoped.searchParams.set("options", "-c search_path=" + schema);
    return scoped.toString();
  };
  const cli = (schema: string, ...args: string[]) => promisify(execFile)(process.execPath,
    ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
    { env: { ...process.env, DATABASE_URL: url(schema) } });
  try {
    await admin.query("CREATE SCHEMA " + source + "; CREATE SCHEMA " + target);
    // Deployment migration 009 is deliberately separate from ensureSchema.
    const keysDDL = await readFile("db/migrations/009_product_payment_keys.sql", "utf8");
    Object.assign(process.env, { DATABASE_URL: url(source), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
    await ensureSchema();
    await query(keysDDL);
    await t.test("a surviving relation row blocks cold-start seeding without a product file", async () => {
      const id = "orphan-account";
      await query(`INSERT INTO auth_users (id,email,nickname,locale,role,status,created_at)
        VALUES ($1,'orphan@example.test','Fixture','en-GB','student','pending','2025-01-01')`, [id]);
      await query("DELETE FROM auth_changes WHERE table_name='users' AND id=$1", [id]);
      const account = () => query("SELECT id,email,xmin::text FROM auth_users WHERE id=$1", [id]);
      const initial = await account();
      assert.equal(initial.rowCount, 1);
      try {
        await assert.rejects(readProductData(), /Stored product snapshot is missing/);
        let entered = false;
        await assert.rejects(editProductData(() => { entered = true; }), /Stored product snapshot is missing/);
        assert.equal(entered, false);
        assert.deepEqual((await account()).rows, initial.rows);
        assert.equal((await query("SELECT 1 FROM app_files UNION ALL SELECT 1 FROM orm_rows")).rowCount, 0);
      } finally {
        await query("DELETE FROM auth_users WHERE id=$1", [id]);
      }
    });
    const now = "2026-01-02T00:00:00.000Z", old = "2024-01-01T00:00:00.000Z";
    const notice = { userId: "learner", title: "Title", body: "Synthetic", readAt: null, createdAt: now };
    const log = { userId: "learner", occurredAt: now, channel: "in_app", status: "delivered",
      failureReason: null, isTest: false } as const;
    const templateId = "SUB_RENEWAL_SUCCESS";
    const params = sampleTemplateParams(templateId);
    const pendingId = await editProductData(data => {
      data.users.push({ id: notice.userId, nickname: "Learner", role: "student", locale: "en-GB", status: "active",
        email: "learner@example.test", emailVerifiedAt: old, passwordHash: null, createdAt: old });
      const template = data.notificationTemplates?.find(row => row.id === templateId);
      assert.ok(template);
      template.emailEnabled = true;
      data.stripeEvents = [{ id: "sample-event", type: "test", processedAt: now }];
      data.notifications = [{ ...notice, id: "last" }, { ...notice, id: "deleted", createdAt: old }];
      data.notificationLog = [{ ...log, id: "dedup", eventKey: "sent-key", notificationId: "last" },
        { ...log, id: "deleted-log", notificationId: "deleted", occurredAt: old }];
      const event = createNotificationInData(data, {
        userId: notice.userId, templateId, params, eventKey: "pending-key", now,
      });
      assert.ok(event.created);
      return event.notification.id;
    });
    const claims = await claimMailRows("other", now, queue =>
      queue.notifications.filter(n => n.id === pendingId).map(n => ({ notificationId: n.id })));
    assert.deepEqual(claims, [{ notificationId: pendingId }]);
    await query("UPDATE orm_rows SET study_position=-1 WHERE table_name='notifications' AND id=$1", [pendingId]);
    await query("INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES ('notifications','first',$1,-2)",
      [{ ...notice, id: "first", withdrawnAt: now }]);
    await query("UPDATE orm_rows SET payload=payload || $1::jsonb WHERE table_name='notifications' AND id='last'", [{ readAt: now }]);
    const cleanup = await runNotificationRetentionJob({ now, force: true });
    assert.equal(cleanup.notifications, 1);
    assert.equal(cleanup.logs, 1);
    const expected = await readPersistedProductSnapshot();
    assert.deepEqual(expected.notifications.map(n => n.id), ["first", pendingId, "last"]);
    const { rows } = await query(`SELECT content::jsonb->'notifications' AS notices, content::jsonb->'notificationLog' AS logs
        FROM app_files WHERE path='learning_guide/product.json'`);
    assert.deepEqual(rows, [{ notices: [], logs: [] }]);
    const result = await cli(source, "export", file);
    const bytes = await readFile(file);
    const sha = createHash("sha256").update(bytes).digest("hex");
    assert.deepEqual(JSON.parse(result.stdout), { action: "export", sha256: sha, bytes: bytes.length });
    assert.equal((await stat(file)).mode & 0o077, 0);
    const snapshot: ProductData & { notificationJobState?: NotificationJobState } = JSON.parse(bytes.toString());
    assert.deepEqual(expected, snapshot);
    const pending = notificationEmailRow(snapshot.notifications[1]);
    assert.equal(pending.emailClaimedAt, now);
    assert.deepEqual(pending.params, params);
    assert.ok(pending.emailCopy?.en.subject && pending.emailCopy.en.emailBody && pending.emailCopy.zh);
    assert.equal(snapshot.notifications[2].readAt, now);
    assert.deepEqual(snapshot.notificationLog?.map(n => n.eventKey), ["pending-key", "sent-key"]);
    assert.equal(snapshot.notificationJobState?.retentionDay, "2026-01-02");
    await t.test("refuses overwrite and a digest mismatch before restore", async () => {
      await assert.rejects(cli(source, "export", file));
      await assert.rejects(cli(target, "restore", file, "0".repeat(64), "--empty-only"));
      assert.deepEqual(await readFile(file), bytes);
    });
    await t.test("requires migration 009 and refuses an external product pointer", async () => {
      await assert.rejects(cli(target, "restore", file, sha, "--empty-only"), /Apply migration 009/);
      await admin.query("SET search_path TO " + target);
      await admin.query(keysDDL);
      await admin.query("RESET search_path");
      await query("UPDATE app_files SET storage='s3', s3_key='unused' WHERE path='learning_guide/product.json'");
      await assert.rejects(cli(source, "export", join(dir, "external.json")), /PostgreSQL product.json required/);
    });
    await t.test("precommit readback mismatch rolls back all imported state", async () => {
      const bad = join(dir, "invalid.json");
      // A revocation record is not a restorable session. Hydration must hide it.
      const tampered = JSON.stringify({ ...snapshot, sessions: [{ id: "expired", rowRevoked: true,
        userId: "", tokenHash: "", expiresAt: "1970-01-01T00:00:00.000Z" }] });
      await writeFile(bad, tampered, { mode: 0o600 });
      await assert.rejects(cli(target, "restore", bad, createHash("sha256").update(tampered).digest("hex"), "--empty-only"), /Restore readback mismatch/);
      const remaining = await admin.query("SELECT 1 FROM " + target + ".app_files UNION ALL SELECT 1 FROM " + target + ".orm_rows UNION ALL SELECT 1 FROM " + target + ".product_payment_keys");
      assert.equal(remaining.rowCount, 0);
    });
    await t.test("refuses an otherwise empty restore target with an uncheckpointed revocation", async () => {
      const id = "revoked-session";
      await admin.query(`INSERT INTO ${target}.auth_changes(table_name,id) VALUES ('sessions',$1)`, [id]);
      try {
        await assert.rejects(cli(target, "restore", file, sha, "--empty-only"), /Product destination is not empty/);
        const remaining = await admin.query(`SELECT id FROM ${target}.auth_changes WHERE table_name='sessions'`);
        assert.deepEqual(remaining.rows, [{ id }]);
        assert.equal((await admin.query(`SELECT 1 FROM ${target}.app_files UNION ALL SELECT 1 FROM ${target}.orm_rows`)).rowCount, 0);
      } finally {
        await admin.query(`DELETE FROM ${target}.auth_changes WHERE table_name='sessions' AND id=$1`, [id]);
      }
    });
    await t.test("reopens a second schema, compares every logical field and refuses a second import", async () => {
      await cli(target, "restore", file, sha, "--empty-only");
      await cli(target, "verify", file, sha);
      await assert.rejects(cli(target, "restore", file, sha, "--empty-only"), /destination is not empty/);
      await cli(target, "verify", file, sha);
      const keys = await admin.query("SELECT kind, external_id, owner_id FROM " + target + ".product_payment_keys");
      assert.deepEqual(keys.rows, [{ kind: "event", external_id: "sample-event", owner_id: "sample-event" }]);
      const overlay = await admin.query("SELECT id FROM " + target +
        ".orm_rows WHERE table_name='notifications' ORDER BY study_position");
      assert.deepEqual(overlay.rows.map(r => r.id), ["first", pendingId, "last"]);
      await admin.query("UPDATE " + target + ".orm_rows SET payload=payload - 'readAt' WHERE table_name='notifications' AND id='last'");
      await assert.rejects(cli(target, "verify", file, sha));
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA IF EXISTS " + source + " CASCADE; DROP SCHEMA IF EXISTS " + target + " CASCADE");
    await admin.end();
    process.env = original;
    await rm(dir, { recursive: true, force: true });
  }
});
