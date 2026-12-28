import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { editProductData, ensureProductData } from "@/repositories/productRepository";
import { defaultPortalContent } from "@/lib/portalContent";
import { readCatalogueCategoryLabels } from "@/repositories/portalCategoryRows";
import { readSessionRows } from "@/repositories/sessionRead";
import { completePortalSessionDevice, createSession, deleteSession, getPortalSessionByToken,
  getSettingsAccountBySessionToken, getUserBySessionToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";

test("PostgreSQL session writes isolate learners and never restore a signed-out snapshot session", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "sessions_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });
  const sockets = new Set<Socket>();
  const events = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  events.subscribe(track);
  try {
    await ensureSchema();
    const createdAt = "2025-01-01T00:00:00.000Z", expiresAt = "2099-01-01T00:00:00.000Z";
    const pc = { type: "pc" as const, system: "Mac", browser: null, countryCode: "GB" };
    const mobile = { type: "mobile" as const, system: "iPhone", browser: "Safari", countryCode: "FR" };
    const browser = { type: pc.type, system: pc.system, browser: "Chrome" };
    const desktop = randomUUID(), phone = randomUUID(), unrelated = randomUUID();
    const payload = "x".repeat(256 * 1024);
    await editProductData(data => {
      for (const id of ["a", "b"]) {
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id + "@example.test", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
      }
      data.sessions.push(
        { id: "old", userId: "a", tokenHash: hashToken(desktop), createdAt, expiresAt, device: pc },
        { id: "phone", userId: "a", tokenHash: hashToken(phone), createdAt: "2025-01-02T00:00:00.000Z", expiresAt, device: mobile },
        { id: "other", userId: "b", tokenHash: hashToken(unrelated), createdAt, expiresAt, device: pc });
      data.conversations.push({ id: "other", userId: "b", courseId: "course", lessonId: null, mode: "lecture",
        updatedAt: createdAt, messages: [{ role: "user", content: payload, createdAt }] });
    });
    const versions = async (all = false) => (await query(`
      SELECT path AS name, xmin::text AS version FROM app_files
      UNION ALL SELECT table_name||':'||id, xmin::text FROM orm_rows
        WHERE $1 OR table_name <> 'sessions' OR id='other'
      UNION ALL SELECT 'auth_users:'||id, xmin::text FROM auth_users
      UNION ALL SELECT 'auth_sessions:'||id, xmin::text FROM auth_sessions
        WHERE $1 OR id='other' ORDER BY 1`, [all])).rows;
    const baseline = await versions();
    async function storedSession(token: string) {
      const { rows } = await admin.query(`
        SELECT user_id, expires_at, device, browser_device
        FROM ${schema}.auth_sessions WHERE token_hash = $1`, [hashToken(token)]);
      assert.ok(rows.length <= 1);
      return rows[0];
    }
    async function signedOut(token: string) {
      assert.equal(await getUserBySessionToken(token), null);
      assert.equal(await getUserBySessionToken(token, true), null);
      assert.equal(await getPortalSessionByToken(token), null);
      assert.equal(await getSettingsAccountBySessionToken(token), null);
      assert.ok(!(await ensureProductData()).sessions.some(s => s.tokenHash === hashToken(token)));
    }

    await t.test("settings and browser completion touch only this session", async () => {
      const start = received();
      const settings = await getSettingsAccountBySessionToken(desktop, browser);
      assert.equal(settings?.currentDeviceIndex, 0);
      assert.deepEqual(settings?.devices, [{ ...pc, browser: "Chrome" }, mobile]);
      const proof = (await getPortalSessionByToken(desktop))!.deviceCompletion!.proof;
      assert.equal(await completePortalSessionDevice(phone, proof, browser), false);
      assert.equal(await completePortalSessionDevice(desktop, proof, browser), true);
      const bytes = received() - start;
      t.diagnostic("Settings and completion received " + bytes + " bytes");
      assert.ok(bytes > 0 && bytes < payload.length);
      assert.deepEqual(await versions(), baseline);
      assert.deepEqual(await storedSession(desktop), {
        user_id: "a", expires_at: expiresAt, device: pc, browser_device: browser,
      });
      assert.deepEqual(await storedSession(phone), {
        user_id: "a", expires_at: expiresAt, device: mobile, browser_device: null,
      });
      const unchanged = await versions(true);
      assert.equal(await completePortalSessionDevice(desktop, proof, browser), true);
      assert.deepEqual(await versions(true), unchanged);
      assert.equal((await getSettingsAccountBySessionToken(desktop))?.devices[0].browser, "Chrome");
    });

    await t.test("replacing a desktop retires its relation, keeps the phone and changes no unrelated rows", async () => {
      const start = received();
      const fresh = await createSession("a", { replaceExisting: "preserve-other-device-type", device: pc });
      const bytes = received() - start;
      t.diagnostic("Replacing one session received " + bytes + " bytes");
      assert.ok(bytes > 0 && bytes < payload.length);
      assert.deepEqual(await versions(), baseline);
      assert.equal(await storedSession(desktop), undefined);
      await signedOut(desktop);
      assert.deepEqual(await storedSession(fresh.token), {
        user_id: "a", expires_at: fresh.expiresAt, device: pc, browser_device: null,
      });
      assert.equal((await getUserBySessionToken(phone))?.id, "a");
      assert.equal((await getSettingsAccountBySessionToken(fresh.token))?.currentDeviceIndex, 1);
      assert.equal((await getUserBySessionToken(unrelated))?.id, "b");
      assert.ok(!(await ensureProductData()).sessions.some(s => s.id === "old"));
      await deleteSession(fresh.token);
      assert.equal(await storedSession(fresh.token), undefined);
      await signedOut(fresh.token);
    });

    await t.test("logout survives a full edit and retries do not write", async () => {
      const start = received();
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.auth_users, ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        await deleteSession(phone);
      } finally {
        await admin.query("ROLLBACK");
      }
      const bytes = received() - start;
      assert.ok(bytes > 0 && bytes < payload.length);
      assert.deepEqual(await versions(), baseline);
      assert.equal(await storedSession(phone), undefined);
      await signedOut(phone);
      const before = await versions(true);
      await deleteSession(phone);
      await deleteSession("unknown-token");
      assert.deepEqual(await versions(true), before);
      await editProductData(data => { data.users.find(u => u.id === "a")!.nickname = "Changed"; });
      await signedOut(phone);
      await signedOut(desktop);
      assert.equal((await getUserBySessionToken(unrelated))?.id, "b");
      assert.deepEqual((await ensureProductData()).sessions.map(s => s.id), ["other"]);
    });

    await t.test("two simultaneous replacements leave exactly one usable session", async () => {
      const both = await Promise.all([createSession("a", { replaceExisting: true }), createSession("a", { replaceExisting: true })]);
      const checks = await Promise.all(both.map(s => getUserBySessionToken(s.token)));
      assert.equal(checks.filter(Boolean).length, 1);
      const stored = (await Promise.all(both.map(s => storedSession(s.token)))).filter(Boolean);
      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.device, null);
      assert.equal(stored[0]?.browser_device, null);
      assert.equal((await ensureProductData()).sessions.filter(s => s.userId === "a").length, 1);
      assert.equal((await getUserBySessionToken(unrelated))?.id, "b");
    });

    await t.test("same-millisecond devices stay ordered through replacement, checkpoint and logout", async test => {
      const sharedTime = "2026-12-27T12:00:00.000Z";
      test.mock.timers.enable({ apis: ["Date"], now: new Date(sharedTime) });
      await editProductData(data => {
        data.sessions = data.sessions.filter(session => session.userId !== "a");
      });
      const unchanged = await versions();
      const desktop = await createSession("a", { replaceExisting: "preserve-other-device-type", device: pc });
      // Model a surviving checkpoint position ahead of the write sequence.
      await query("UPDATE auth_sessions SET study_position=10001 WHERE token_hash=$1", [hashToken(desktop.token)]);
      const phone = await createSession("a", { replaceExisting: "preserve-other-device-type", device: mobile });
      const sessionOrder = async () => (await admin.query<{
        token_hash: string; created_at: string; study_position: string;
      }>(`SELECT token_hash, created_at, study_position::text FROM ${schema}.auth_sessions
        WHERE user_id='a' ORDER BY study_position`)).rows;
      const pair = await sessionOrder();
      assert.deepEqual(pair.map(row => row.token_hash), [hashToken(desktop.token), hashToken(phone.token)]);
      assert.deepEqual(pair.map(row => row.created_at), [sharedTime, sharedTime]);
      assert.ok(BigInt(pair[1].study_position) > BigInt(pair[0].study_position));
      const indexed = await readSessionRows(hashToken(phone.token), { settings: true });
      assert.deepEqual(indexed?.sessions.map(session => session.tokenHash), [hashToken(desktop.token), hashToken(phone.token)]);
      assert.deepEqual((await getSettingsAccountBySessionToken(phone.token))?.devices, [pc, mobile]);
      assert.equal((await getSettingsAccountBySessionToken(desktop.token))?.currentDeviceIndex, 0);
      assert.equal((await getSettingsAccountBySessionToken(phone.token))?.currentDeviceIndex, 1);
      assert.deepEqual(await versions(), unchanged, "logging in on both devices must leave the aggregate untouched");

      const replacement = await createSession("a", { replaceExisting: "preserve-other-device-type", device: pc });
      const expectedOrder = [hashToken(phone.token), hashToken(replacement.token)];
      assert.deepEqual((await sessionOrder()).map(row => row.token_hash), expectedOrder);
      assert.deepEqual(await versions(), unchanged, "replacing the desktop must also stay on the row path");
      await signedOut(desktop.token);
      await editProductData(data => {
        assert.deepEqual(data.sessions.filter(session => session.userId === "a").map(session => session.tokenHash), expectedOrder);
      });
      assert.deepEqual((await sessionOrder()).map(row => row.token_hash), expectedOrder);
      assert.deepEqual((await getSettingsAccountBySessionToken(replacement.token))?.devices, [mobile, pc]);
      assert.equal((await getSettingsAccountBySessionToken(phone.token))?.currentDeviceIndex, 0);
      assert.equal((await getSettingsAccountBySessionToken(replacement.token))?.currentDeviceIndex, 1);

      await deleteSession(phone.token);
      await signedOut(phone.token);
      await editProductData(() => undefined);
      await signedOut(phone.token);
      assert.deepEqual((await sessionOrder()).map(row => row.token_hash), [hashToken(replacement.token)]);
      const remaining = await getSettingsAccountBySessionToken(replacement.token);
      assert.deepEqual(remaining?.devices, [pc]);
      assert.equal(remaining?.currentDeviceIndex, 0);
      assert.equal((await getUserBySessionToken(unrelated))?.id, "b");
    });

    await t.test("ties preserve snapshot device order and a missing marker falls back to the complete edit", async () => {
      const tied = randomUUID(), next = randomUUID();
      await editProductData(data => {
        data.sessions = data.sessions.filter(s => s.userId !== "a");
        data.sessions.push(
          { id: "z", userId: "a", createdAt, expiresAt, tokenHash: hashToken(tied), device: pc },
          { id: "a", userId: "a", createdAt, expiresAt, tokenHash: hashToken(next), device: mobile });
      });
      const start = received();
      const second = await getSettingsAccountBySessionToken(next);
      const bytes = received() - start;
      t.diagnostic("Equal time settings received " + bytes + " bytes");
      assert.deepEqual(second?.devices, [pc, mobile]);
      assert.equal(second?.currentDeviceIndex, 1);
      assert.equal((await getSettingsAccountBySessionToken(tied))?.currentDeviceIndex, 0);
      assert.ok(bytes > 0 && bytes < payload.length);

      // The fallback must retain legacy display order when its ordinals are unavailable.
      for (const position of [null, 1]) {
        await query("UPDATE auth_sessions SET study_position=$1 WHERE user_id='a' AND id IN ('a','z')", [position]);
        assert.equal(await readSessionRows(hashToken(next), { settings: true }), undefined);
        const fallback = await getSettingsAccountBySessionToken(next);
        assert.deepEqual(fallback?.devices, [pc, mobile]);
        assert.equal(fallback?.currentDeviceIndex, 1);
      }
      await query("SELECT auth_export_legacy()");
      await query("DELETE FROM product_row_state");
      await deleteSession(tied);
      await signedOut(tied);
      assert.equal((await getSettingsAccountBySessionToken(next))?.currentDeviceIndex, 0);
    });

    await t.test("missing legacy regions affect display and real completion, but not authentication or logout", async () => {
      const userId = "legacy-device";
      const retained = randomUUID(), revoked = randomUUID();
      const retainedHash = hashToken(retained), revokedHash = hashToken(revoked);
      await editProductData(data => {
        data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
          email: userId + "@example.test", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
        data.sessions.push(
          { id: "legacy-desktop", userId, tokenHash: retainedHash, createdAt, expiresAt, device: pc },
          { id: "legacy-phone", userId, tokenHash: revokedHash, createdAt: "2025-01-02T00:00:00.000Z",
            expiresAt, device: { ...mobile, browser: null } });
      });
      const fixture = await query("UPDATE auth_sessions SET device=device - 'countryCode' WHERE user_id=$1", [userId]);
      assert.equal(fixture.rowCount, 2);
      assert.equal((await query("SELECT auth_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_ready, true);
      const beforeSettings = await versions(true);
      await admin.query("BEGIN");
      try {
        // The old region comes from the same login in the stored file.
        // No ORM hydration is needed even when a relation lacks the field.
        await admin.query(`LOCK TABLE ${schema}.orm_rows IN ACCESS EXCLUSIVE MODE`);
        assert.deepEqual((await getSettingsAccountBySessionToken(retained))?.devices, [pc, { ...mobile, browser: null }]);
      } finally {
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(await versions(true), beforeSettings);
      const unchanged = await versions();
      const retainedVersion = async () => (await query(
        "SELECT xmin::text AS version FROM auth_sessions WHERE token_hash=$1", [retainedHash])).rows[0]?.version;
      const before = await retainedVersion();
      assert.ok(before);

      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        assert.equal((await getUserBySessionToken(retained))?.id, userId);
        const completion = (await getPortalSessionByToken(retained))?.deviceCompletion;
        const revokedCompletion = (await getPortalSessionByToken(revoked))?.deviceCompletion;
        assert.ok(completion && revokedCompletion);
        assert.deepEqual(completion.labels, { type: pc.type, system: pc.system, browser: null });
        assert.equal(await completePortalSessionDevice(retained, completion.proof, mobile), true);
        assert.equal(await retainedVersion(), before);
        await Promise.all([deleteSession(revoked), deleteSession(revoked)]);
        assert.equal(await getUserBySessionToken(revoked), null);
        assert.equal(await completePortalSessionDevice(revoked, revokedCompletion.proof, mobile), false);
      } finally {
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(await versions(), unchanged, "logout of the old device must leave the aggregate and unrelated rows untouched");
      assert.equal(await storedSession(revoked), undefined);
      await signedOut(revoked);
      assert.deepEqual((await getSettingsAccountBySessionToken(retained))?.devices, [pc]);

      const completion = (await getPortalSessionByToken(retained))?.deviceCompletion;
      assert.ok(completion);
      assert.equal(await completePortalSessionDevice(retained, completion.proof, browser), true);
      assert.deepEqual((await getSettingsAccountBySessionToken(retained))?.devices, [{ ...pc, browser: "Chrome" }]);
      assert.deepEqual(await storedSession(retained), {
        user_id: userId, expires_at: expiresAt, device: pc, browser_device: browser,
      });
      await signedOut(revoked);
    });

    await t.test("expired legacy devices do not send current settings through the aggregate", async () => {
      const userId = "expired-device";
      const current = randomUUID(), expired = randomUUID();
      await editProductData(data => {
        data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
          email: userId + "@example.test", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
        data.sessions.push(
          { id: "current-device", userId, tokenHash: hashToken(current), createdAt, expiresAt, device: pc },
          { id: "old-device", userId, tokenHash: hashToken(expired), createdAt, expiresAt: "Sat, 01 Jan 2000 00:00:00 GMT", device: mobile });
      });
      const fixture = await query("UPDATE auth_sessions SET device=device - 'countryCode', study_position=NULL WHERE id='old-device'");
      assert.equal(fixture.rowCount, 1);
      assert.equal((await query("SELECT auth_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_ready, true);
      const before = await versions(true);
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const settings = await getSettingsAccountBySessionToken(current);
        assert.equal(settings?.user.id, userId);
        assert.deepEqual(settings?.devices, [pc]);
        assert.equal(settings?.currentDeviceIndex, 0);
        assert.equal(await getSettingsAccountBySessionToken(expired), null);
      } finally {
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(await versions(true), before);
      assert.ok(await storedSession(expired), "reading settings must not delete an expired row");
    });
    await t.test("the settings footer reads published categories and defaults without opening the product file", async () => {
      const withoutFile = async () => {
        await admin.query("BEGIN");
        try {
          await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
          return await readCatalogueCategoryLabels();
        } finally {
          await admin.query("ROLLBACK");
        }
      };
      assert.deepEqual(await withoutFile(), defaultPortalContent.categories);

      const categories = defaultPortalContent.categories.map(category => category.id === "Science"
        ? { ...category, labels: { ...category.labels, "en-GB": "Local science label" } }
        : category);
      await editProductData(data => { data.portalContent = { ...defaultPortalContent, categories }; });
      assert.deepEqual(await withoutFile(), categories);
      await admin.query(`INSERT INTO ${schema}.orm_rows(table_name,id,payload)
        VALUES ('doc:portalContent','ambiguous',$1::jsonb)`, [{ ...defaultPortalContent, categories: [] }]);
      assert.equal(await readCatalogueCategoryLabels(), undefined);
    });
  } finally {
    events.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
