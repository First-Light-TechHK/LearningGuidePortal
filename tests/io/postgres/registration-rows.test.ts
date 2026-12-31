import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import nodemailer from "nodemailer";
import { Client } from "pg";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-verification/route";
import { POST as activate } from "@/app/api/auth/verify-email/route";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { registrationState } from "@/repositories/registrationRows";
import { hashToken } from "@/services/productIdentity";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { authenticateUser, getEmailAuthState, issueEmailVerificationToken, prepareVerificationEmail,
  registerUser, registerUserAttempt, requestEmailVerification, verifyEmailToken } from "@/services/productStore";

test("registration retains one-time verification and delivery ordering in PostgreSQL", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const previous = { ...process.env };
  const schema = "registration_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const password = randomUUID();
  const input = (email: string) => ({ email, password, nickname: "Test Student", termsAccepted: true });
  const request = (body: unknown) => new Request("http://localhost:3000", { method: "POST", body: JSON.stringify(body) });
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    EMAIL_VERIFICATION_REQUIRED: "1", SMTP_HOST: "localhost", SMTP_USER: "local@example.test", SMTP_PASS: randomUUID() });
  const accepted: string[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(mail: { text: string }) {
      const link = new URL(mail.text.match(/https?:[^\s]+/)![0]);
      accepted.push(link.searchParams.get("token")!);
      return { accepted: ["test"] };
    }
  }));
  try {
    await ensureSchema();
    await editProductData(data => { data.users = []; data.verificationTokens = []; });
    const base = async () => (await query("SELECT xmin::text AS v FROM app_files WHERE path='learning_guide/product.json'")).rows[0].v;
    const ready = async () => (await query<{ auth_ready: boolean }>("SELECT auth_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_ready;
    const exportLegacy = async () => {
      assert.equal(await ready(), true);
      await query("SELECT auth_export_legacy()");
      assert.equal(await ready(), false);
    };
    type VerificationRow = {
      id: string; user_id: string; token_hash: string; delivery_pending: boolean;
      created_at: string; expires_at: string; used_at: string | null;
    };
    const readAttempts = async (userId: string) => (await query<VerificationRow>(`
      SELECT id,user_id,token_hash,delivery_pending,created_at,expires_at,used_at FROM auth_verification
      WHERE user_id=$1 ORDER BY study_position`, [userId])).rows;
    const legacyAuth = async () => (await query(`
      SELECT table_name,id,payload,study_position FROM orm_rows
      WHERE table_name IN ('users','sessions','verificationTokens') ORDER BY table_name,id`)).rows;
    const before = await base();
    const beforeLegacy = await legacyAuth();
    await t.test("concurrent duplicate registration sends once, activation is single use, login and welcome survive", async () => {
      const email = "one@example.test";
      assert.equal((await register(request({ ...input(email), termsAccepted: false }))).status, 400);
      const replies = await Promise.all([email, email.toUpperCase()].map(value => register(request(input(value)))));
      assert.deepEqual(replies.map(r => r.status), [200, 200]);
      assert.equal(accepted.length, 1);
      await assert.rejects(authenticateUser(email, password), /Verify/);
      assert.equal((await requestEmailVerification(email)).accepted, false);
      const outcomes = await Promise.all([1,2].map(() => activate(request({ token: accepted[0] }))));
      assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 400]);
      const user = await authenticateUser(email, password);
      assert.equal(user.status, "active");
      const links = await readAttempts(user.id);
      assert.equal(links.length, 1);
      assert.equal(links[0].token_hash, hashToken(accepted[0]));
      assert.equal(links[0].delivery_pending, false);
      assert.ok(links[0].used_at);
      assert.equal((await register(request(input(email)))).status, 200);
      assert.equal(accepted.length, 1);
      const data = await readProductData();
      assert.equal(data.users.filter(u => u.email === email).length, 1);
      assert.equal(data.notifications.filter(n => n.userId === user.id && n.title === "Welcome to Learning Guide").length, 1);
    });
    await t.test("normal registration writes the relational state without rewriting the legacy snapshot or rows", async () => {
      assert.equal(await base(), before);
      assert.deepEqual(await legacyAuth(), beforeLegacy);
      assert.equal(await ready(), true);
    });
    await t.test("email status retains lifecycle and cooldown without reading secret or profile fields", async subtest => {
      const clock = Date.parse("2026-04-01T00:00:00.000Z");
      subtest.mock.timers.enable({ apis: ["Date"], now: clock });
      const user = await registerUser(input("verification-status@example.test"));
      const target = await registerUser(input("verification-status-target@example.test"));
      await issueEmailVerificationToken(user.id);
      const deactivatedAt = new Date(clock).toISOString();
      await editProductData(data => {
        const current = data.users.find(account => account.id === user.id)!;
        current.country = "Japan";
        current.deactivatedAt = deactivatedAt;
        current.mergedIntoUserId = target.id;
      });

      const prior = await base();
      const attempts = await readAttempts(user.id);
      const state = await registrationState(user.email);
      assert.deepEqual(state, {
        users: [{ id: user.id, email: user.email, status: "pending", emailVerifiedAt: null,
          deactivatedAt, mergedIntoUserId: target.id }],
        verificationTokens: [{ userId: user.id, createdAt: attempts[0].created_at }],
      });
      assert.deepEqual(await getEmailAuthState(user.email), { exists: true, pending: true, retryAfter: 60 });
      await assert.rejects(requestEmailVerification(user.email), /recipient changed/);
      assert.deepEqual(await readAttempts(user.id), attempts);
      assert.equal(await base(), prior);
    });
    await t.test("failed welcome insert rolls back activation and lets the same link retry", async () => {
      const user = await registerUser(input("atomic@example.test"));
      const raw = await issueEmailVerificationToken(user.id);
      const other = await registerUser(input("activation-control@example.test"));
      await issueEmailVerificationToken(other.id);
      const owners = new Set([user.id, other.id]);
      const accountState = async () => {
        const data = await readProductData();
        const { rows: users } = await query<{ id: string; status: string; email_verified_at: string | null }>(`
          SELECT id,status,email_verified_at FROM auth_users WHERE id=ANY($1::text[]) ORDER BY id`, [[...owners]]);
        const tokens = (await Promise.all([...owners].map(readAttempts))).flat();
        return { users, tokens, notices: data.notifications.filter(n => owners.has(n.userId)) };
      };
      const beforeActivation = await accountState();
      const beforeBase = await base();
      const priorLink = beforeActivation.tokens.find(v => v.user_id === user.id);
      assert.ok(priorLink);
      assert.equal(priorLink.used_at, null);
      assert.equal(priorLink.delivery_pending, false);
      // Reject the next welcome insertion without touching any existing notice.
      await query(`ALTER TABLE orm_rows ADD CONSTRAINT test_welcome_unavailable CHECK (
        table_name <> 'notifications' OR payload->>'title' IS DISTINCT FROM 'Welcome to Learning Guide') NOT VALID`);
      try {
        await assert.rejects(verifyEmailToken(raw), (error: unknown) =>
          error instanceof Error && "constraint" in error && error.constraint === "test_welcome_unavailable");
        assert.deepEqual(await accountState(), beforeActivation);
        assert.equal(await base(), beforeBase);
        await assert.rejects(authenticateUser(user.email, password), /Verify/);
      } finally {
        await query("ALTER TABLE orm_rows DROP CONSTRAINT test_welcome_unavailable");
      }
      assert.equal((await verifyEmailToken(raw)).id, user.id);
      assert.equal((await authenticateUser(user.email, password)).status, "active");
      await assert.rejects(verifyEmailToken(raw));
      const after = await accountState();
      assert.ok(after.tokens.find(v => v.id === priorLink.id)?.used_at);
      assert.equal(await base(), beforeBase);
      assert.equal(after.notices.filter(n => n.userId === user.id && n.title === "Welcome to Learning Guide").length, 1);
      assert.deepEqual(after.tokens.filter(row => row.user_id === other.id), beforeActivation.tokens.filter(row => row.user_id === other.id));
      assert.deepEqual(after.notices.filter(row => row.userId === other.id), beforeActivation.notices.filter(row => row.userId === other.id));
      assert.deepEqual(after.users.find(u => u.id === other.id), beforeActivation.users.find(u => u.id === other.id));
    });
    await t.test("failed delivery and late acceptance never activate an unconfirmed reservation", async () => {
      const user = await registerUser(input("delay@example.test"));
      const old = await issueEmailVerificationToken(user.id);
      const failed = await prepareVerificationEmail(user.id, user.email, false);
      let rejected = "";
      await assert.rejects(failed(async token => { rejected = token; throw new Error("mail failed"); }), /mail failed/);
      const failedRow = (await readAttempts(user.id)).find(row => row.token_hash === hashToken(rejected));
      assert.ok(failedRow);
      assert.equal(failedRow.delivery_pending, true);
      assert.equal(failedRow.used_at, null);
      await assert.rejects(verifyEmailToken(rejected));
      const slow = await prepareVerificationEmail(user.id, user.email, false);
      let late = "";
      await slow(async token => {
        late = token;
        const reserved = (await readAttempts(user.id)).find(row => row.token_hash === hashToken(token));
        assert.ok(reserved);
        assert.equal(reserved.delivery_pending, true);
        assert.equal(reserved.used_at, null);
        await assert.rejects(verifyEmailToken(token));
        assert.equal((await verifyEmailToken(old)).id, user.id);
      });
      await assert.rejects(verifyEmailToken(late));
      const closed = (await readAttempts(user.id)).find(row => row.token_hash === hashToken(late));
      assert.ok(closed?.used_at);
      assert.equal(closed.delivery_pending, true);
      assert.equal((await getEmailAuthState(user.email)).pending, false);
    });
    await t.test("newer SMTP acceptance invalidates older links, daily quota includes attempts", async () => {
      const user = await registerUser(input("order@example.test"));
      const first = await prepareVerificationEmail(user.id, user.email, false);
      const last = await prepareVerificationEmail(user.id, user.email, false);
      const [newer, older] = await readAttempts(user.id);
      assert.equal(newer.delivery_pending, true);
      assert.equal(older.delivery_pending, true);
      let a = "", b = "";
      await last(async token => { b = token; });
      const confirmed = await readAttempts(user.id);
      assert.deepEqual(confirmed[0], { ...newer, delivery_pending: false });
      assert.equal(confirmed[0].token_hash, hashToken(b));
      assert.equal(confirmed[1].id, older.id);
      assert.equal(confirmed[1].delivery_pending, true);
      assert.ok(confirmed[1].used_at);
      await first(async token => { a = token; });
      assert.equal(confirmed[1].token_hash, hashToken(a));
      assert.deepEqual(await readAttempts(user.id), confirmed);
      await assert.rejects(verifyEmailToken(a));
      assert.equal((await verifyEmailToken(b)).id, user.id);
      const limited = await registerUser(input("limit@example.test"));
      for (let i = 0; i < 10; i++) await issueEmailVerificationToken(limited.id);
      await assert.rejects(issueEmailVerificationToken(limited.id), /DAILY_LIMIT/);
    });
    await t.test("older SMTP acceptance preserves the newer reservation until the newer delivery succeeds", async subtest => {
      const clock = Date.parse("2026-04-01T00:00:00.000Z");
      subtest.mock.timers.enable({ apis: ["Date"], now: clock });
      const user = await registerUser(input("ordered-resends@example.test"));
      const before = await base();
      const older = await requestEmailVerification(user.email);
      assert.ok(older.accepted && older.delivery);
      const olderToken = Promise.withResolvers<string>();
      const acceptOlder = Promise.withResolvers<void>();
      const olderDelivery = older.delivery.send(async token => {
        olderToken.resolve(token);
        await acceptOlder.promise;
      });
      const newerToken = Promise.withResolvers<string>();
      const acceptNewer = Promise.withResolvers<void>();
      let newerDelivery: Promise<void> | undefined;
      try {
        const olderRaw = await olderToken.promise;
        subtest.mock.timers.setTime(clock + 60_000);
        const newer = await requestEmailVerification(user.email);
        assert.ok(newer.accepted && newer.delivery);
        newerDelivery = newer.delivery.send(async token => {
          newerToken.resolve(token);
          await acceptNewer.promise;
        });
        const newerRaw = await newerToken.promise;
        const [newerRow, olderRow] = await readAttempts(user.id);
        assert.equal(newerRow.token_hash, hashToken(newerRaw));
        assert.equal(olderRow.token_hash, hashToken(olderRaw));
        assert.equal(newerRow.delivery_pending, true);
        assert.equal(olderRow.delivery_pending, true);

        acceptOlder.resolve();
        await olderDelivery;
        assert.deepEqual(await readAttempts(user.id), [newerRow, { ...olderRow, delivery_pending: false }]);
        await assert.rejects(verifyEmailToken(newerRaw), /invalid/);
        acceptNewer.resolve();
        await newerDelivery;
        const confirmed = await readAttempts(user.id);
        assert.deepEqual(confirmed, [
          { ...newerRow, delivery_pending: false },
          { ...olderRow, delivery_pending: false, used_at: new Date(clock + 60_000).toISOString() },
        ]);
        await assert.rejects(verifyEmailToken(olderRaw), /invalid/);
        assert.equal((await verifyEmailToken(newerRaw)).id, user.id);
        await assert.rejects(verifyEmailToken(newerRaw), /invalid/);
        assert.equal(await base(), before);
      } finally {
        acceptOlder.resolve();
        acceptNewer.resolve();
        await Promise.allSettled([olderDelivery, newerDelivery]);
      }
    });
    await t.test("used historical date formats still consume the rolling quota", async () => {
      const user = await registerUser(input("daily-history@example.test"));
      const recent = new Date(Date.now() - 3_600_000).toUTCString();
      await editProductData(data => {
        for (let i = 0; i < 10; i++) data.verificationTokens.push({
          userId: user.id, id: randomUUID(), tokenHash: hashToken(randomUUID()), createdAt: recent, usedAt: recent, expiresAt: recent
        });
      });
      const result = await requestEmailVerification(user.email);
      assert.equal(result.accepted, false);
      assert.ok("code" in result && result.code === "daily_limit");
      const links = await readAttempts(user.id);
      assert.equal(links.length, 10);
      assert.ok(links.every(v => v.used_at === recent && !v.delivery_pending));
    });
    await t.test("the rolling cap includes normalized historical timestamps at the inclusive boundary", async subtest => {
      const clock = Date.parse("2026-03-05T00:00:00.000Z");
      const cutoff = "2026-03-04T00:00:00.000Z";
      const legacy = "2026-02-31T24:00:00.000Z";
      subtest.mock.timers.enable({ apis: ["Date"], now: clock });
      assert.equal(new Date(legacy).toISOString(), cutoff);
      const user = await registerUser(input("daily-calendar-rollover@example.test"));
      await editProductData(data => {
        for (const createdAt of [...Array<string>(9).fill(cutoff), legacy]) {
          data.verificationTokens.push({ id: randomUUID(), userId: user.id, tokenHash: hashToken(randomUUID()),
            createdAt, expiresAt: cutoff, usedAt: cutoff });
        }
      });
      assert.equal(await ready(), true);
      const original = await readAttempts(user.id);
      assert.equal(original.length, 10);
      assert.equal(original.at(-1)?.created_at, legacy);
      const before = await base();
      assert.deepEqual(await requestEmailVerification(user.email), { accepted: false, code: "daily_limit", retryAfter: 0 });
      assert.deepEqual(await readAttempts(user.id), original);
      subtest.mock.timers.setTime(clock + 1);
      const next = await requestEmailVerification(user.email);
      assert.ok(next.accepted && next.delivery);
      assert.equal((await readAttempts(user.id)).length, 11);
      assert.equal(await base(), before);
    });
    await t.test("resend opens at 60 seconds and activation keeps an existing welcome when notice coverage is absent", async subtest => {
      const clock = Date.parse("2026-04-01T00:00:00.000Z");
      subtest.mock.timers.enable({ apis: ["Date"], now: clock });
      const user = await registerUser(input("cooldown-exact@example.test"));
      const prior = await issueEmailVerificationToken(user.id);
      const welcome = { id: randomUUID(), userId: user.id, title: "Welcome to Learning Guide",
        body: "Previously delivered welcome", readAt: new Date(clock).toISOString(), createdAt: new Date(clock).toISOString() };
      await editProductData(data => { data.notifications.unshift(welcome); });
      assert.equal(await ready(), true);
      await query("UPDATE product_row_state SET notice_rows=false WHERE singleton");
      const before = await base();
      const deliveries = accepted.length;
      subtest.mock.timers.setTime(clock + 59_999);
      const cooldown = await resend(request({ email: user.email }));
      assert.equal(cooldown.status, 429);
      const tooSoon = await cooldown.json();
      assert.equal(tooSoon.code, "VERIFICATION_RATE_LIMITED");
      assert.equal(tooSoon.data.retryAfter, 1);
      assert.equal(accepted.length, deliveries);
      assert.equal((await readAttempts(user.id)).length, 1);
      subtest.mock.timers.setTime(clock + 60_000);
      const reopened = await resend(request({ email: user.email }));
      assert.equal(reopened.status, 200);
      assert.deepEqual((await reopened.json()).data, { accepted: true, retryAfter: 60 });
      assert.equal(accepted.length, deliveries + 1);
      assert.equal(await base(), before);
      assert.equal((await activate(request({ token: prior }))).status, 400);
      const link = accepted.at(-1);
      assert.ok(link);
      assert.equal((await activate(request({ token: link }))).status, 200);
      assert.equal((await activate(request({ token: link }))).status, 400);
      const notices = (await readProductData()).notifications.filter(n => n.userId === user.id && n.title === welcome.title);
      assert.deepEqual(notices, [welcome]);
    });
    await t.test("a full aggregate edit and a stale coverage marker cannot resurrect or hide tokens", async () => {
      const user = await registerUser(input("compact@example.test"));
      const older = await issueEmailVerificationToken(user.id);
      await editProductData(data => { data.users.find(u => u.id === user.id)!.country = "UK"; });
      const newer = await issueEmailVerificationToken(user.id);
      const attempts = await readAttempts(user.id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].used_at, null);
      assert.ok(attempts[1].used_at);
      await query("UPDATE app_files SET updated_at=now() WHERE path='learning_guide/product.json'");
      await assert.rejects(verifyEmailToken(older));
      assert.equal((await verifyEmailToken(newer)).country, "UK");
      await editProductData(data => { data.users.find(u => u.id === user.id)!.country = "US"; });
      await assert.rejects(verifyEmailToken(newer));
      assert.equal((await authenticateUser(user.email, password)).country, "US");
      assert.equal((await registerUserAttempt(input(user.email))).created, false);
    });
    await t.test("after explicit export a legacy verification document wins and a later full write cannot undo activation", async () => {
      const user = await registerUser(input("document@example.test"));
      const valid = await issueEmailVerificationToken(user.id);
      await prepareVerificationEmail(user.id, user.email, false);
      const [pending, confirmed] = await readAttempts(user.id);
      assert.equal(pending.delivery_pending, true);
      assert.equal(confirmed.delivery_pending, false);
      await exportLegacy();
      const exported = await query<{ id: string; token_hash: string }>(`
        SELECT id,payload->>'tokenHash' AS token_hash FROM orm_rows
        WHERE table_name='verificationTokens' AND payload->>'userId'=$1 ORDER BY study_position`, [user.id]);
      assert.deepEqual(exported.rows, [
        { id: pending.id, token_hash: `pending:${pending.token_hash}` },
        { id: confirmed.id, token_hash: hashToken(valid) },
      ]);
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:verificationTokens','verificationTokens','[]')");
      await assert.rejects(verifyEmailToken(valid));
      await query("DELETE FROM orm_rows WHERE table_name='doc:verificationTokens'");
      assert.equal((await verifyEmailToken(valid)).id, user.id);
      await editProductData(data => { data.users.find(u => u.id === user.id)!.country = "US"; });
      await assert.rejects(verifyEmailToken(valid));
      assert.equal((await authenticateUser(user.email, password)).country, "US");
      const notices = (await readProductData()).notifications.filter(n => n.userId === user.id);
      assert.equal(notices.filter(n => n.title === "Welcome to Learning Guide").length, 1);
    });
    await t.test("a missing legacy token row can recover a link that exists in the old base", async () => {
      const user = await registerUser(input("legacy@example.test"));
      const valid = await issueEmailVerificationToken(user.id);
      await editProductData(data => { data.users.find(u => u.id === user.id)!.country = "FR"; });
      const token = (await readProductData()).verificationTokens.find(v => v.userId === user.id);
      assert.ok(token);
      await exportLegacy();
      // A pre-cutover snapshot could still carry the undeleted token inline.
      await query(`UPDATE app_files
        SET content=(content::jsonb || jsonb_build_object('verificationTokens',jsonb_build_array($1::jsonb)))::text
        WHERE path='learning_guide/product.json'`, [token]);
      const removed = await query("DELETE FROM orm_rows WHERE table_name='verificationTokens' AND payload->>'userId'=$1", [user.id]);
      assert.equal(removed.rowCount, 1);
      assert.equal((await verifyEmailToken(valid)).country, "FR");
      await assert.rejects(verifyEmailToken(valid));
    });
    await t.test("expired token is denied and a changed recipient cannot reserve a delivery", async () => {
      const user = await registerUser(input("expired@example.test"));
      const expired = await issueEmailVerificationToken(user.id);
      await editProductData(data => {
        data.verificationTokens.find(v => v.userId === user.id)!.expiresAt = "2001-01-01T00:00:00Z";
        data.users.find(u => u.id === user.id)!.email = "renamed@example.test";
      });
      const [expiredRow] = await readAttempts(user.id);
      assert.equal(expiredRow.expires_at, "2001-01-01T00:00:00Z");
      await assert.rejects(verifyEmailToken(expired));
      await assert.rejects(prepareVerificationEmail(user.id, user.email, false), /recipient/);
      assert.deepEqual(await readAttempts(user.id), [expiredRow]);
      assert.equal((await getEmailAuthState("renamed@example.test")).pending,true);
    });
    await t.test("concurrent resends keep the newest attempt first across compaction without rewriting the base", async () => {
      const user = await registerUser(input("cooldown@example.test"));
      const old = await issueEmailVerificationToken(user.id);
      await editProductData(data => {
        data.verificationTokens.find(v => v.userId === user.id)!.createdAt = "2001-01-01T00:00:00Z";
      });
      const beforeResend = await base();
      const attempts = await Promise.all([requestEmailVerification(user.email), requestEmailVerification(user.email)]);
      assert.equal(attempts.filter(a => a.accepted && a.delivery).length,1);
      assert.equal(attempts.filter(a => !a.accepted && a.code === "cooldown").length,1);
      assert.ok((await getEmailAuthState(user.email)).retryAfter > 0);
      const sent = attempts.find(a => a.accepted && a.delivery);
      assert.ok(sent?.accepted && sent.delivery);
      let current = "";
      await sent.delivery.send(async token => { current = token; });
      const afterResend = await base();
      const issued = await readAttempts(user.id);
      assert.equal(issued.length, 2);
      assert.equal(issued[0].token_hash, hashToken(current));
      assert.equal(issued[0].delivery_pending, false);
      assert.equal(issued[0].used_at, null);
      assert.ok(issued[1].used_at);
      await editProductData(() => undefined);
      assert.deepEqual(await readAttempts(user.id), issued);
      assert.ok((await getEmailAuthState(user.email)).retryAfter > 0);
      await assert.rejects(verifyEmailToken(old));
      assert.equal((await verifyEmailToken(current)).id, user.id);
      await assert.rejects(verifyEmailToken(current));
      assert.equal(afterResend, beforeResend, "activation resend rewrote the base");
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = previous;
  }
});
