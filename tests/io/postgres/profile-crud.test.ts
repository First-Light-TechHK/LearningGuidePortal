import assert from "node:assert/strict";
import { randomUUID, scryptSync } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { editProductData, ensureProductData } from "@/repositories/productRepository";
import { getPortalSessionByToken, getSettingsAccountBySessionToken, getUserBySessionToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { authenticateUser, updateUserProfile, setUserLocale, saveTutorFeedbackPreference } from "@/services/productStore";

test("profile edits update one learner, and password changes atomically retire only that learner's sessions", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "profile_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });
  const sockets = new Set<Socket>();
  const events = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  events.subscribe(track);
  try {
    await ensureSchema();
    const createdAt = "2025-01-01T00:00:00.000Z", expiresAt = "2099-01-01T00:00:00.000Z";
    const desktop = randomUUID(), phone = randomUUID(), unrelated = randomUUID();
    const payload = "x".repeat(256 * 1024), password = randomUUID();
    const form = { userId: "a", nickname: "Alice", locale: "zh-CN" as const };
    await editProductData(data => {
      for (const id of ["a", "b"]) {
        const salt = randomUUID();
        const passwordHash = ["scrypt", salt, scryptSync(password, salt, 64).toString("hex")].join("$");
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id + "@example.test", passwordHash, emailVerifiedAt: createdAt, createdAt });
      }
      data.sessions.push(
        { id: "old", userId: "a", tokenHash: hashToken(desktop), createdAt, expiresAt },
        { id: "phone", userId: "a", tokenHash: hashToken(phone), createdAt, expiresAt },
        { id: "other", userId: "b", tokenHash: hashToken(unrelated), createdAt, expiresAt });
      data.conversations.push({ id: "other", userId: "b", courseId: "course", lessonId: null, mode: "lecture",
        updatedAt: createdAt, messages: [{ role: "user", content: payload, createdAt }] });
    });
    const versions = async (scope: "all" | "profile" | "password") => (await query(`
      SELECT path AS name, xmin::text AS version FROM app_files
      UNION ALL SELECT table_name||':'||id, xmin::text FROM orm_rows
        WHERE ($1='all' OR table_name <> 'users' OR id <> 'a')
          AND ($1<>'password' OR table_name <> 'sessions' OR id='other')
      UNION ALL SELECT 'account:'||id,xmin::text FROM auth_users WHERE $1='all' OR id<>'a'
      UNION ALL SELECT 'login:'||id,xmin::text FROM auth_sessions WHERE $1<>'password' OR user_id<>'a' ORDER BY 1`, [scope])).rows;

    await t.test("validation failures have no side effects", async () => {
      const before = await versions("all");
      await assert.rejects(updateUserProfile({ ...form, currentPassword: "wrong", newPassword: "new-password" }),
        { code: "CURRENT_PASSWORD_INCORRECT" });
      await assert.rejects(updateUserProfile({ ...form, currentPassword: password, newPassword: "small" }),
        { code: "NEW_PASSWORD_TOO_SHORT" });
      await assert.rejects(updateUserProfile({ ...form, educationalBackground: { category: "science", field: "history" } }),
        { code: "EDUCATIONAL_BACKGROUND_INVALID" });
      assert.deepEqual(await versions("all"), before);
    });

    await t.test("a profile change retains omitted fields, newer settings and both devices", async () => {
      await query("UPDATE auth_users SET extra=extra || '{\"tutorFeedbackEnabled\":true}' WHERE id='a'");
      const before = await versions("profile"), start = received();
      const changed = await updateUserProfile({ ...form, country: "  GB ", currentPassword: "", newPassword: "",
        areasOfInterest: ["  Maths  ", "Maths", "Art", " "], educationalBackground: { category: "science", field: "physics" } });
      const bytes = received() - start;
      assert.equal(changed.tutorFeedbackEnabled, true);
      assert.equal(changed.country, "GB");
      assert.equal(changed.nickname, form.nickname);
      assert.deepEqual(changed.areasOfInterest, ["Maths", "Art"]);
      assert.equal((await getUserBySessionToken(phone))?.nickname, "Alice");
      assert.equal((await getUserBySessionToken(desktop))?.locale, "zh-CN");
      t.diagnostic("Profile edit received " + bytes + " bytes");
      assert.ok(bytes > 0 && bytes < payload.length);
      assert.deepEqual(await versions("profile"), before);
      assert.deepEqual((await updateUserProfile(form)).educationalBackground, changed.educationalBackground);
    });

    await t.test("a nickname edit leaves credentials, address, settings and the no-op row untouched", async () => {
      const owner = () => query("SELECT xmin::text AS version, nickname, extra->>'country' AS region FROM auth_users WHERE id='a'");
      // An unrelated column has a write side effect. It must not be targeted,
      // even by an UPDATE that would put the original value back.
      await query(`CREATE FUNCTION guard_identity() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'unrelated identity write'; END $$;
        CREATE TRIGGER guard_identity BEFORE UPDATE OF email, password_hash, locale, role, status, email_verified_at, created_at, extra
        ON auth_users FOR EACH ROW EXECUTE FUNCTION guard_identity()`);
      try {
        const nickname = "Nickname only";
        await updateUserProfile({ userId: "a", nickname });
        const first = (await owner()).rows[0];
        assert.equal(first.nickname, nickname);
        assert.equal(first.region, "GB");
        await updateUserProfile({ userId: "a", nickname });
        assert.equal((await owner()).rows[0].version, first.version);
        await updateUserProfile({ userId: "a", nickname: form.nickname });
      } finally {
        await query("DROP TRIGGER guard_identity ON auth_users");
      }
    });

    await t.test("an explicit region wins over concurrent browser suggestions", async () => {
      assert.equal((await updateUserProfile({ userId: "b", countryIfUnset: "GB" })).country, "GB");
      await updateUserProfile({ userId: "b", country: null });
      await Promise.all([
        updateUserProfile({ userId: "b", country: "JP" }),
        updateUserProfile({ userId: "b", countryIfUnset: "GB", nickname: "Bob" }),
      ]);
      const saved = await getUserBySessionToken(unrelated);
      assert.equal(saved?.country, "JP");
      assert.equal(saved?.nickname, "Bob");
      assert.equal((await updateUserProfile({ userId: "b", countryIfUnset: "FR" })).country, "JP");
    });

    await t.test("concurrent partial edits preserve independent fields and both sessions", async () => {
      await Promise.all([
        updateUserProfile({ userId: "a", country: "HK" }),
        updateUserProfile({ userId: "a", ageRange: "25-34" }),
        updateUserProfile({ userId: "a", education: "College" }),
      ]);
      for (const token of [desktop, phone]) {
        const profile = await getUserBySessionToken(token);
        assert.equal(profile?.country, "HK");
        assert.equal(profile?.ageRange, "25-34");
        assert.equal(profile?.education, "College");
        assert.equal(profile?.locale, "zh-CN");
        assert.equal(profile?.nickname, "Alice");
      }
      const cleared = await updateUserProfile({ userId: "a", ageRange: null });
      assert.equal(cleared.ageRange, null);
      assert.equal(cleared.country, "HK");
      assert.equal(cleared.education, "College");
    });

    await t.test("a failed revocation rolls back the new password and profile together", async () => {
      await query(`CREATE FUNCTION block_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'forced revocation failure'; END $$;
        CREATE TRIGGER block_revoke BEFORE UPDATE OR DELETE ON auth_sessions
        FOR EACH ROW WHEN (OLD.id='phone') EXECUTE FUNCTION block_revoke()`);
      const before = await versions("all");
      try {
        await assert.rejects(updateUserProfile({ ...form, nickname: "Rejected", currentPassword: password, newPassword: randomUUID() }),
          /forced revocation failure/);
        assert.deepEqual(await versions("all"), before);
        assert.equal((await authenticateUser("a@example.test", password)).nickname, "Alice");
        assert.equal((await getUserBySessionToken(phone))?.id, "a");
      } finally { await query("DROP TRIGGER block_revoke ON auth_sessions"); }
    });

    await t.test("language and feedback edits preserve concurrent profile changes and unrelated data", async () => {
      const before = await versions("profile"), start = received();
      const [language, feedback] = await Promise.all([
        setUserLocale("a", "en-GB"), saveTutorFeedbackPreference("a", false),
        updateUserProfile({ userId: "a", nickname: "New name" }),
      ]);
      const bytes = received() - start;
      t.diagnostic("Preference writes received " + bytes + " bytes");
      assert.equal(language, "en-GB");
      assert.equal(feedback, true);
      for (const token of [phone, desktop]) {
        const saved = await getUserBySessionToken(token);
        assert.equal(saved?.locale, "en-GB");
        assert.equal(saved?.nickname, "New name");
        assert.equal(saved?.tutorFeedbackEnabled, false);
      }
      assert.deepEqual(await versions("profile"), before);
      assert.ok(bytes > 0 && bytes < payload.length);
    });

    await t.test("unchanged preferences and a superseded suggestion do not rewrite data", async () => {
      const before = await versions("all");
      assert.equal((await updateUserProfile({ userId: "b", countryIfUnset: "FR" })).country, "JP");
      assert.equal(await setUserLocale("a", "en-GB"), "en-GB");
      assert.equal(await saveTutorFeedbackPreference("a", false), true);
      assert.equal(await saveTutorFeedbackPreference("missing", true), false);
      assert.deepEqual(await versions("all"), before);
    });

    await t.test("two rotations using the same previous password cannot both succeed", async () => {
      const before = await versions("password"), start = received();
      const candidates = [randomUUID(), randomUUID()];
      const outcomes = await Promise.allSettled(candidates.map(newPassword => updateUserProfile({ ...form, currentPassword: password, newPassword })));
      const bytes = received() - start;
      const winner = outcomes.findIndex(r => r.status === "fulfilled");
      assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
      const failure = outcomes.find(r => r.status === "rejected");
      assert.equal(failure?.reason.code, "CURRENT_PASSWORD_INCORRECT");
      await assert.rejects(authenticateUser("a@example.test", password), /incorrect/);
      const signedIn = await authenticateUser("a@example.test", candidates[winner]);
      assert.equal(signedIn.id, "a");
      assert.equal(signedIn.nickname, "Alice");
      assert.equal(signedIn.locale, "zh-CN");
      assert.equal(signedIn.country, "HK");
      assert.equal(signedIn.education, "College");
      for (const token of [desktop, phone]) {
        assert.equal(await getUserBySessionToken(token), null);
        assert.equal(await getUserBySessionToken(token, true), null);
        assert.equal(await getPortalSessionByToken(token), null);
        assert.equal(await getSettingsAccountBySessionToken(token), null);
      }
      assert.equal((await getUserBySessionToken(unrelated))?.id, "b");
      assert.deepEqual((await ensureProductData()).sessions.map(s => s.id), ["other"]);
      t.diagnostic("Competing password edits received " + bytes + " bytes");
      assert.ok(bytes > 0 && bytes < payload.length);
      assert.deepEqual(await versions("password"), before);
      await editProductData(data => { data.users.find(u => u.id === "b")!.nickname = "Updated"; });
      assert.equal(await getUserBySessionToken(desktop), null);
      assert.equal((await authenticateUser("a@example.test", candidates[winner])).id, "a");
    });

    await t.test("a pending password login cannot issue a fresh session after rotation commits", async () => {
      const { POST: signIn } = await import("@/app/api/auth/login/route");
      const userId = randomUUID(), email = userId + "@example.test", next = randomUUID();
      await editProductData(data => {
        data.users.push({ ...data.users.find(u => u.id === "b")!, id: userId, email });
      });
      // Make both calls verify the old credential, then let the password
      // change acquire the very same user lock before the session insert.
      const gate = await getPool().connect();
      const waitFor = async (count: number) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const { rows } = await gate.query(`SELECT count(*)::int AS waiting FROM pg_locks
            WHERE locktype='advisory' AND NOT granted AND classid=719306 AND objsubid=2
              AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
              AND objid::bigint=(hashtext($1)::bigint & 4294967295)`, [userId]);
          if (rows[0].waiting >= count) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("The expected password and login transactions did not reach the same user lock");
      };
      const pending: Promise<unknown>[] = [];
      let released = false;
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock(719306, hashtext($1))", [userId]);
        const rotation = updateUserProfile({ ...form, userId, currentPassword: password, newPassword: next });
        pending.push(rotation.catch(() => {}));
        await waitFor(1);
        const login = signIn(new Request("http://localhost/api/auth/login", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }),
        }));
        pending.push(login.catch(() => {}));
        await waitFor(2);
        await gate.query("COMMIT");
        released = true;
        const [, response] = await Promise.all([rotation, login]);
        assert.equal(response.status, 401);
        assert.equal(response.headers.has("set-cookie"), false);
        const body = await response.json();
        assert.equal(body.code, "AUTHENTICATION_FAILED");
        assert.deepEqual(Object.keys(body).sort(), ["code", "ok", "requestId"]);
        assert.equal((await authenticateUser(email, next)).id, userId);
        assert.deepEqual((await ensureProductData()).sessions.map(s => s.id), ["other"]);
      } finally {
        try { if (!released) await gate.query("ROLLBACK"); } finally { gate.release(); }
        await Promise.all(pending);
      }
    });

    await t.test("preferences only change a user who still has access at write time", async () => {
      for (const state of [{ status: "disabled" }, { status: "active", deactivatedAt: createdAt }]) {
        const userId = randomUUID();
        await editProductData(data => {
          const source = data.users.find(u => u.id === "b")!;
          data.users.push({ ...source, id: userId, email: userId + "@example.test",
            status: state.status as "disabled" | "active", deactivatedAt: state.deactivatedAt });
        });
        const before = await versions("all");
        assert.equal(await saveTutorFeedbackPreference(userId, true), false);
        await assert.rejects(updateUserProfile({ userId, nickname: "Denied" }));
        await assert.rejects(setUserLocale(userId, "zh-CN"));
        await assert.rejects(updateUserProfile({ userId, currentPassword: password, newPassword: randomUUID() }));
        assert.deepEqual(await versions("all"), before);
      }
    });

    await t.test("without row coverage password rotation still revokes the old session", async () => {
      await query("DELETE FROM product_row_state");
      const next = randomUUID();
      await updateUserProfile({ ...form, userId: "b", currentPassword: password, newPassword: next });
      assert.equal(await getUserBySessionToken(unrelated), null);
      await assert.rejects(authenticateUser("b@example.test", password), /incorrect/);
      assert.equal((await authenticateUser("b@example.test", next)).id, "b");
    });
  } finally {
    events.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
