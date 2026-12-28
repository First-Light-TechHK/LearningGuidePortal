import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import { POST } from "@/app/api/integration/notifications/events/route";
import type { ProductSubscription } from "@/contracts/product";
import { editProductData } from "@/repositories/productRepository";
import { updateTemplate } from "@/services/notifications/service";
import { sampleTemplateParams } from "@/services/notifications/templates";
import { ensureSchema, getPool, postgresSsl, query, schemaIsCurrent } from "@/services/persistence/db";

test("email and paid course-launch events use the current audience without rewriting the product snapshot", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "notice_audience_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1250");
  const token = randomUUID();
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    NOTIFICATIONS_SERVICE_TOKEN: token });

  const day = 86_400_000;
  const now = Date.now();
  const date = (days: number) => new Date(now + days * day).toISOString();
  const learner = (id: string) => ({
    id, email: id + "@example.test", locale: "en-GB" as const, nickname: id, passwordHash: null,
    role: "student" as const, status: "active" as const, emailVerifiedAt: date(-10), createdAt: date(-10),
  });
  const active: Omit<ProductSubscription, "id" | "userId"> = {
    planId: "epicureanism-pc-6", courseId: "epicureanism", source: "purchase", state: "active",
    validFrom: date(-10), validTo: date(4), cancelAtPeriodEnd: false,
  };
  const launch = "COURSE_NEW_LAUNCH";
  const reply = "HELPDESK_TICKET_REPLIED";
  const send = async (eventKey: string, address?: { email?: string; userId?: string }, eventType = launch) => {
    const response = await POST(new Request("https://portal.example.test/api/integration/notifications/events", {
      method: "POST", headers: { "x-notifications-token": token },
      body: JSON.stringify({ eventType, eventKey, params: sampleTemplateParams(eventType), ...address }),
    }));
    return { status: response.status, body: await response.json() };
  };
  const withoutSnapshot = async <T>(run: () => Promise<T>) => {
    await admin.query("BEGIN");
    try {
      await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
      return await run();
    } finally {
      await admin.query("ROLLBACK");
    }
  };
  const stored = async (eventKey: string) => {
    const { rows } = await query<{ user: string; event: string; table: string; failure: string | null }>(`
      SELECT payload->>'userId' AS "user", payload->>'eventKey' AS event, table_name AS "table",
        payload->>'failureReason' AS failure
      FROM orm_rows WHERE table_name IN ('notifications','notificationLog')
        AND (payload->>'eventKey'=$1 OR starts_with(payload->>'eventKey',$1 || ':'))
      ORDER BY table_name, payload->>'userId', payload->>'eventKey'`, [eventKey]);
    return rows;
  };
  const snapshot = async () => {
    const { rows } = await query(`SELECT md5(content) AS digest, xmin::text FROM app_files
      WHERE path='learning_guide/product.json'`);
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const paid = ["buyer", "end", "grace", "grace-default"];
  try {
    await ensureSchema();
    assert.equal(await schemaIsCurrent(), true);
    const indexSql = await readFile("db/migrations/063_notification_audience_indexes.sql", "utf8");
    await query(indexSql);
    await query(indexSql);
    await editProductData(data => {
      data.users.push(...[...paid, "staff-grant", "expired", "old-grace", "superseded"].map(learner),
        { ...learner("address-only"), emailVerifiedAt: null },
        { ...learner("unverified"), emailVerifiedAt: null },
        { ...learner("historical"), email: "\u00a0Legacy@Example.test\t" },
        { ...learner("inactive"), status: "disabled" },
        { ...learner("deactivated"), deactivatedAt: date(-1) });
      const subscribe = (id: string, change: Partial<ProductSubscription> = {}) =>
        data.subscriptions.push({ ...active, ...change, id: "purchase-" + id, userId: id });
      subscribe("buyer");
      // A second eligible period must still produce one notification.
      data.subscriptions.push({ ...active, id: "another-purchase", userId: "buyer" });
      subscribe("end", { state: "cancel_at_period_end", cancelAtPeriodEnd: true,
        validTo: date(1).replace("Z", "+00:00") });
      subscribe("grace", { state: "grace", validTo: date(-8), graceEndsAt: date(1) });
      subscribe("grace-default", { state: "grace", validTo: date(-2) });
      subscribe("staff-grant", { source: "trial" });
      subscribe("expired", { validTo: date(-1) });
      subscribe("old-grace", { state: "grace", validTo: date(-4) });
      subscribe("superseded", { supersededBy: "another-purchase" });
      subscribe("unverified");
      subscribe("inactive");
      subscribe("deactivated");
    });
    const before = await snapshot();

    await t.test("email matching respects recipient ownership, legacy spelling, conflict precedence and replay", async () => {
      await withoutSnapshot(async () => {
        const sends = await Promise.all([
          send("email-request", { email: " ADDRESS-ONLY@example.test " }, reply),
          send("email-request", { email: "address-only@example.test" }, reply),
        ]);
        assert.ok(sends.every(result => result.status === 200));
        assert.equal(sends.filter(result => result.body.created).length, 1);
        assert.equal(sends.filter(result => result.body.reason === "duplicate").length, 1);
        assert.equal((await send("historic-address", { email: "legacy@example.test" }, reply)).body.created, true);
        assert.equal((await send("address-user-first", { email: "legacy@example.test", userId: "buyer" }, reply)).body.created, true);
        assert.equal((await send("missing-address", { email: "missing@example.test" }, reply)).status, 404);
        assert.equal((await send("disabled-address", { email: "inactive@example.test" }, reply)).status, 404);
      });
      assert.deepEqual((await stored("email-request")).map(row => row.user), ["address-only", "address-only"]);
      assert.deepEqual((await stored("historic-address")).map(row => row.user), ["historical", "historical"]);
      assert.deepEqual((await stored("address-user-first")).map(row => row.user), ["buyer", "buyer"]);
      assert.deepEqual(await stored("missing-address"), []);
      assert.deepEqual(await stored("disabled-address"), []);
      assert.deepEqual(await snapshot(), before);
    });

    await t.test("publishing fans out to current verified paid learners with atomic replay and independent readback", async () => {
      const attempts = await withoutSnapshot(() => Promise.all([send("published"), send("published")]));
      const [delivered] = attempts.filter(result => result.body.created);
      const [duplicate] = attempts.filter(result => result.body.reason === "duplicate");
      assert.equal(delivered.body.recipients, 4);
      assert.equal(duplicate.body.recipients, 4);
      assert.equal(delivered.body.notificationIds.length, 4);
      assert.deepEqual(await stored("published"), ["notificationLog", "notifications"].flatMap(table =>
        paid.map(user => ({ user, event: "published:" + user, table, failure: null }))));
      assert.deepEqual(await snapshot(), before);
    });

    await t.test("a failed batch rolls back every recipient, while disable consumes each eligible event key", async () => {
      await query(`ALTER TABLE orm_rows ADD CONSTRAINT test_reject_launch_audit CHECK (
        table_name <> 'notificationLog' OR payload->>'eventKey' IS DISTINCT FROM 'audit-fault:grace') NOT VALID`);
      try {
        await assert.rejects(withoutSnapshot(() => send("audit-fault")), { code: "23514" });
      } finally {
        await query("ALTER TABLE orm_rows DROP CONSTRAINT test_reject_launch_audit");
      }
      assert.deepEqual(await stored("audit-fault"), []);
      assert.equal((await withoutSnapshot(() => send("audit-fault"))).body.recipients, 4);

      await updateTemplate({ id: launch, enabled: false, operator: "test.operator" });
      const disabled = await withoutSnapshot(() => send("paused-launch"));
      assert.equal(disabled.body.reason, "disabled");
      const after = await stored("paused-launch");
      assert.deepEqual(after, paid.map(user => ({
        user, event: "paused-launch:" + user, table: "notificationLog", failure: "notification disabled",
      })));
      await updateTemplate({ id: launch, enabled: true, operator: "test.operator" });
      assert.equal((await withoutSnapshot(() => send("paused-launch"))).body.reason, "duplicate");
      assert.deepEqual(await stored("paused-launch"), after);
    });

    await t.test("a historical subscription document overrides an otherwise covered paid audience", async () => {
      const historical = { ...active, id: "historic-purchase", userId: "address-only" };
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:subscriptions','subscriptions',$1::jsonb)",
        [JSON.stringify([historical])]);
      assert.equal((await send("historical-audience")).body.reason, "no_recipients");
      assert.deepEqual(await stored("historical-audience"), []);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
