import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { hashToken } from "@/services/productIdentity";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { authenticateUser, createSession, getUserBySessionToken, issuePasswordResetToken,
  registerUser, requestPasswordReset, resetPassword, verifyEmailToken } from "@/services/productStore";

test("reset links remain ordered, single-use and atomic across the account and sessions", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "reset_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", EMAIL_VERIFICATION_REQUIRED: "1" });
  const password = randomUUID();
  const create = (email: string) => registerUser({ email, password, nickname: "Test Student" });
  const base = async () => (await query(
    "SELECT xmin::text AS version FROM app_files WHERE path='learning_guide/product.json'"
  )).rows[0].version;
  try {
    await ensureSchema();
    await editProductData(data => { data.users = []; data.sessions = []; data.passwordResetTokens = []; });
    await t.test("one reservation despite concurrent requests, one winner for a pending mailbox, no base rewrite", async () => {
      const email = "one@example.test";
      const owner = await create(email);
      const before = await base();
      const replies = await Promise.all([email, " ONE@example.test "].map(value => requestPasswordReset(value, true)));
      assert.ok(replies.every(r => r.accepted));
      const tokens = replies.flatMap(r => r.token ? [r.token] : []);
      assert.equal(tokens.length, 1);
      await assert.rejects(issuePasswordResetToken(owner.id), /Please wait/);
      const next = randomUUID();
      const outcomes = await Promise.allSettled([1, 2].map(() => resetPassword(tokens[0], next)));
      assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
      assert.ok(outcomes.some(r => r.status === "rejected" && /invalid/.test(r.reason.message)));
      const current = await authenticateUser(email, next);
      assert.equal(current.id, owner.id);
      assert.equal(current.status, "active");
      assert.ok(current.emailVerifiedAt);
      assert.equal(await base(), before);
    });
    await t.test("session retirement rolls back with the password and token, unrelated and stale login identities stay isolated", async () => {
      const email = "two@example.test";
      const owner = await create(email);
      const other = await create("other@example.test");
      await editProductData(data => {
        for (const u of data.users) { u.status = "active"; u.emailVerifiedAt = new Date().toISOString(); }
      });
      const oldIdentity = await authenticateUser(email, password);
      const { token: oldSession } = await createSession(owner.id);
      const { token: otherSession } = await createSession(other.id);
      await editProductData(() => undefined); // both sessions are present in the base too
      const before = await base();
      const token = await issuePasswordResetToken(owner.id);
      await query("CREATE FUNCTION refuse_revocation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'revocation failed'; END $$");
      await query("CREATE TRIGGER blocked AFTER UPDATE OR DELETE ON auth_sessions FOR EACH ROW EXECUTE FUNCTION refuse_revocation()");
      const next = randomUUID();
      try { await assert.rejects(resetPassword(token, next), /revocation failed/); }
      finally { await query("DROP TRIGGER blocked ON auth_sessions"); }
      assert.equal((await getUserBySessionToken(oldSession))?.id, owner.id);
      assert.equal((await authenticateUser(email, password)).id, owner.id);
      assert.equal((await resetPassword(token, next)).id, owner.id);
      await assert.rejects(createSession(owner.id, { passwordIdentity: oldIdentity }), /incorrect/);
      assert.ok(!await getUserBySessionToken(oldSession));
      assert.equal((await getUserBySessionToken(otherSession))?.id, other.id);
      assert.equal(await base(), before);
      await editProductData(() => undefined);
      assert.ok(!await getUserBySessionToken(oldSession));
      await assert.rejects(resetPassword(token, next), /invalid/);
      assert.equal((await authenticateUser(email, next)).id, owner.id);
    });
    await t.test("ordered resend survives legacy compaction and expires previous links", async () => {
      const email = "again@example.test";
      const owner = await create(email);
      const old = await issuePasswordResetToken(owner.id);
      await editProductData(data => {
        data.passwordResetTokens.find(x => x.userId === owner.id)!.createdAt = "2020-01-01T00:00:00.000Z";
      });
      const beforeResend = await base();
      const resends = await Promise.all([1, 2].map(() => requestPasswordReset(email, true)));
      const tokens = resends.flatMap(r => r.token ? [r.token] : []);
      assert.equal(tokens.length, 1);
      const afterResend = await base();
      const links = async () => (await readProductData()).passwordResetTokens.filter(x => x.userId === owner.id);
      const issued = await links();
      assert.equal(issued.length, 2);
      assert.equal(issued[0].usedAt, null);
      assert.equal(issued[1].usedAt, issued[0].createdAt);
      assert.equal((await requestPasswordReset(email, true)).token, null);
      await assert.rejects(resetPassword(old, password), /invalid/);
      await editProductData(() => undefined);
      assert.deepEqual(await links(), issued);
      assert.equal((await requestPasswordReset(email, true)).token, null);
      await assert.rejects(resetPassword(old, password), /invalid/);
      assert.equal((await resetPassword(tokens[0], password)).id, owner.id);
      await assert.rejects(resetPassword(tokens[0], password), /invalid/);
      assert.equal(afterResend, beforeResend, "password resend rewrote the base");
    });
    await t.test("resend rollback preserves outstanding links, replacement affects only its owner", async () => {
      const email = "rollback@example.test";
      const owner = await create(email);
      const peer = await create("peer@example.test");
      const prior = await issuePasswordResetToken(owner.id);
      const other = await issuePasswordResetToken(peer.id);
      await editProductData(() => undefined);
      const links = async () => (await readProductData()).passwordResetTokens.filter(x => x.userId === owner.id);
      const before = await links();
      await query("CREATE FUNCTION refuse_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'insert refused'; END $$");
      await query("CREATE TRIGGER blocked AFTER INSERT ON auth_password_resets FOR EACH ROW EXECUTE FUNCTION refuse_reset()");
      try { await assert.rejects(requestPasswordReset(email, false), /insert refused/); }
      finally { await query("DROP TRIGGER blocked ON auth_password_resets"); }
      assert.deepEqual(await links(), before);
      const { token } = await requestPasswordReset(email, false);
      assert.ok(token);
      await assert.rejects(resetPassword(prior, password), /invalid/);
      assert.equal((await resetPassword(other, password)).id, peer.id);
      assert.equal((await resetPassword(token, password)).id, owner.id);
    });
    await t.test("missing, deactivated and provider-only accounts preserve the public contract", async () => {
      const email = "external@example.test";
      const owner = await create(email);
      const disabled = await create("disabled@example.test");
      await editProductData(data => {
        const u = data.users.find(x => x.id === owner.id)!;
        u.status = "active"; u.emailVerifiedAt = new Date().toISOString(); u.passwordHash = null;
        data.users.find(x => x.id === disabled.id)!.deactivatedAt = new Date().toISOString();
      });
      const before = await base();
      for (const address of ["absent@example.test", "disabled@example.test"]) {
        assert.deepEqual(await requestPasswordReset(address, true), { accepted: true, token: null });
      }
      const { token } = await requestPasswordReset(email, true);
      assert.ok(token);
      await assert.rejects(resetPassword(token, ""));
      await resetPassword(token, password);
      assert.equal((await authenticateUser(email, password)).id, owner.id);
      assert.equal(await base(), before);
    });
    await t.test("legacy writes and document overrides cannot be bypassed by a stale row", async () => {
      const email = "legacy@example.test";
      const owner = await create(email);
      const token = await issuePasswordResetToken(owner.id);
      await editProductData(() => undefined);
      // A 038 aggregate writer replaces the base then publishes only the older flags.
      await query("UPDATE app_files SET content=content WHERE path='learning_guide/product.json'");
      await query("INSERT INTO product_row_state(singleton, ordered_rows, notice_rows, registration_rows) VALUES(true,true,true,true)");
      assert.equal((await requestPasswordReset(email, true)).token, null);
      await editProductData(() => undefined);
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:passwordResetTokens','passwordResetTokens','[]'::jsonb)");
      await assert.rejects(resetPassword(token, password), /invalid/);
      await query("DELETE FROM orm_rows WHERE table_name='doc:passwordResetTokens'");
      await editProductData(data => {
        data.passwordResetTokens.find(x => x.userId === owner.id)!.expiresAt = "2000-01-01T00:00:00.000Z";
      });
      await assert.rejects(resetPassword(token, password), /invalid/);
      assert.equal((await readProductData()).passwordResetTokens.find(x => x.userId === owner.id)?.usedAt, null);
    });
    await t.test("a stale backoffice mailbox cannot reserve or invalidate the current owner's link", async () => {
      const email = "current@example.test";
      const owner = await create(email);
      await editProductData(data => {
        const u = data.users.find(x => x.id === owner.id)!;
        u.status = "active"; u.emailVerifiedAt = new Date().toISOString();
      });
      await assert.rejects(issuePasswordResetToken(owner.id, "previous@example.test"), /recipient changed/);
      const current = await issuePasswordResetToken(owner.id, email);
      await assert.rejects(issuePasswordResetToken(owner.id, "previous@example.test"), /recipient changed/);
      assert.equal((await resetPassword(current, password)).id, owner.id);
    });
    await t.test("ambiguous historical links must never choose an owner by row order", async () => {
      const a = await create("first@example.test"), b = await create("second@example.test");
      const activation = randomUUID(), recovery = randomUUID();
      const attempts = (proof: string) => [a, b].map(user => ({
        id: randomUUID(), userId: user.id, tokenHash: hashToken(proof), usedAt: null,
        createdAt: "2026-01-01", expiresAt: "2099-01-01",
      }));
      const resetLinks = attempts(recovery), activations = attempts(activation);
      await editProductData(data => { data.passwordResetTokens.push(...resetLinks); });
      try {
        assert.deepEqual((await query("SELECT auth_ready,auth_reset_ready FROM product_row_state")).rows,
          [{ auth_ready: true, auth_reset_ready: false }]);
        const before = await base();
        await assert.rejects(resetPassword(recovery, randomUUID()), /invalid/);
        assert.equal(await base(), before);
        await editProductData(data => { data.verificationTokens.push(...activations); });
        const after = await base();
        await assert.rejects(verifyEmailToken(activation), /invalid/);
        assert.equal(await base(), after);
        const snapshot = await readProductData();
        assert.ok(snapshot.users.filter(u => u.id === a.id || u.id === b.id).every(u => u.status === "pending"));
        assert.ok([...snapshot.passwordResetTokens, ...snapshot.verificationTokens]
          .filter(t => t.userId === a.id || t.userId === b.id).every(t => !t.usedAt));
      } finally {
        await editProductData(data => {
          data.passwordResetTokens = data.passwordResetTokens.filter(t => !resetLinks.some(link => link.id === t.id));
          data.verificationTokens = data.verificationTokens.filter(t => !activations.some(link => link.id === t.id));
        });
      }
    });
    await t.test("deleted reset rows and old app writers cannot falsely certify the current token set", async () => {
      const owner = await create("repair@example.test");
      const token = await issuePasswordResetToken(owner.id);
      await editProductData(() => undefined);
      const certified = async () => (await query("SELECT reset_rows FROM product_row_state WHERE singleton")).rows[0]?.reset_rows === true;
      assert.ok(await certified());
      await query("DELETE FROM orm_rows WHERE table_name='passwordResetTokens' AND payload->>'userId'=$1", [owner.id]);
      assert.equal(await certified(), false);
      assert.equal((await resetPassword(token, password)).id, owner.id);
      assert.ok(await certified());
      await query("UPDATE app_files SET content=content WHERE path='learning_guide/product.json'");
      await query("INSERT INTO product_row_state(singleton,ordered_rows,notice_rows,registration_rows) VALUES(true,true,true,true)");
      assert.equal(await certified(), false);
      await assert.rejects(resetPassword(token, password), /invalid/);
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
