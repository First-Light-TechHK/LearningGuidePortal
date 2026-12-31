import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { OAuth2Client } from "google-auth-library";
import { Client } from "pg";
import { NextRequest } from "next/server";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE, clearCookies, getCookie, installNextHeadersMock, jsonRequest, setCookie, takeSetCookie } from "../harness";

const origin = "http://localhost:3000";
const destination = "/en-GB/account/my-learning?tab=courses";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

test("Google activation keeps the pending owner and removes earlier password and session proofs", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "auth_social_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=1500`);
  Object.assign(process.env, {
    APP_ENV: "DEV", DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres",
    GOOGLE_CLIENT_ID: "local-test.apps.example.test", GOOGLE_CLIENT_SECRET: randomUUID(),
    SESSION_SECRET: randomUUID(), NEXT_PUBLIC_APP_URL: origin, LOCAL_SOCIAL_LOGIN: "0",
  });
  const email = "pending@example.test", pendingPassword = randomUUID(), oldSession = randomUUID();
  const subject = "local-google-subject", code = "local-provider-code", idToken = "local-provider-token";
  let providerProfile = { sub: subject, email: email.toUpperCase(), email_verified: false, nonce: "" };
  const exchange = t.mock.method(OAuth2Client.prototype, "getToken", async (input: { code: string; codeVerifier?: string }) => {
    assert.ok(input.code === code && input.codeVerifier, "the callback must exchange the local code with its verifier");
    return { tokens: { id_token: idToken } };
  });
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async (input: { idToken: string; audience: string }) => {
    assert.ok(input.idToken === idToken && input.audience === process.env.GOOGLE_CLIENT_ID, "the callback must check the intended audience");
    return { getPayload: () => providerProfile };
  });
  installNextHeadersMock();
  clearCookies();
  try {
    const { editProductData, readPersistedProductSnapshot } = await import("@/repositories/productRepository");
    const { registerUser, createSession, issueEmailVerificationToken, verifyEmailToken, requestPasswordReset } = await import("@/services/productStore");
    const { OAUTH_STATE_COOKIE } = await import("@/services/oauthService");
    const { GET: start } = await import("@/app/api/auth/google/route");
    const { GET: callback } = await import("@/app/api/auth/google/callback/route");
    const { GET: me } = await import("@/app/api/auth/me/route");
    const { POST: login } = await import("@/app/api/auth/login/route");
    const { POST: activate } = await import("@/app/api/auth/verify-email/route");
    const { POST: reset } = await import("@/app/api/auth/password-reset/confirm/route");
    const post = (path: string, body: unknown) => jsonRequest("POST", origin + path, body);

    await ensureSchema();
    const pending = await registerUser({ email, password: pendingPassword, nickname: "Original Learner" });
    const peer = await registerUser({ email: "peer@example.test", password: randomUUID(), nickname: "Peer Learner" });
    await verifyEmailToken(await issueEmailVerificationToken(peer.id));
    const { token: peerSession } = await createSession(peer.id);
    // A historical database can still contain a session minted before the
    // current rule that disallows signing in an unverified pending user.
    await editProductData(data => {
      data.sessions.push({ id: "pre-activation-session", userId: pending.id, tokenHash: digest(oldSession),
        createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" });
      data.notifications.push({ id: "existing-owner-notice", userId: pending.id, title: "Existing notice", body: "Fixture",
        category: "course", readAt: null, createdAt: new Date().toISOString() });
    });
    const oldActivation = await issueEmailVerificationToken(pending.id);
    const { token: oldReset } = await requestPasswordReset(email, true);
    assert.ok(oldReset, "the pending registration must have a real recovery proof before Google activation");

    const accountRows = () => control.query(`SELECT id, status, password_hash IS NOT NULL AS password,
      email_verified_at IS NOT NULL AS verified FROM ${schema}.auth_users WHERE email=$1`, [email]);
    const sessionMatches = (cookie: string, userId: string) => control.query(`SELECT count(*)::int AS count
      FROM ${schema}.auth_sessions WHERE token_hash=$1 AND user_id=$2`, [digest(cookie), userId]);
    const assertPending = async () => {
      assert.deepEqual((await accountRows()).rows, [{ id: pending.id, status: "pending", password: true, verified: false }]);
      assert.deepEqual((await sessionMatches(oldSession, pending.id)).rows, [{ count: 1 }]);
      const view = await readPersistedProductSnapshot({ databaseOnly: true });
      assert.equal(view.accounts.filter(account => account.userId === pending.id).length, 0);
      assert.ok(view.verificationTokens.some(token => token.userId === pending.id && token.tokenHash === digest(oldActivation) && !token.usedAt));
      assert.ok(view.passwordResetTokens.some(token => token.userId === pending.id && token.tokenHash === digest(oldReset) && !token.usedAt));
    };

    async function oauthCallback(emailVerified: boolean, signedIn?: string) {
      clearCookies();
      if (signedIn) setCookie(SESSION_COOKIE, signedIn);
      const startPath = "/api/auth/google?locale=en-GB&returnTo=" + encodeURIComponent(destination);
      const launch = await start(jsonRequest("GET", origin + startPath));
      assert.equal(launch.status, 307);
      const authorization = new URL(launch.headers.get("location") ?? "", origin);
      assert.equal(authorization.origin, "https://accounts.google.com");
      const state = authorization.searchParams.get("state"), nonce = authorization.searchParams.get("nonce");
      assert.ok(state && nonce, "the OAuth start must issue a state and nonce");
      takeSetCookie(launch);
      assert.ok(getCookie(OAUTH_STATE_COOKIE), "the OAuth start must issue a transaction cookie");
      providerProfile = { ...providerProfile, email_verified: emailVerified, nonce };
      const query = new URLSearchParams({ state, code });
      const result = await callback(jsonRequest("GET", `${origin}/api/auth/google/callback?${query}`));
      assert.equal(result.status, 303);
      takeSetCookie(result);
      assert.ok(!getCookie(OAUTH_STATE_COOKIE), "the callback must clear its transaction cookie");
      return result;
    }

    async function viewer(token: string) {
      clearCookies();
      setCookie(SESSION_COOKIE, token);
      const response = await me();
      assert.equal(response.status, 200);
      return (await response.json()).user;
    }

    await assertPending();
    assert.equal(await viewer(oldSession), null);
    assert.equal((await viewer(peerSession)).id, peer.id);
    const unverified = await oauthCallback(false);
    assert.equal(new URL(unverified.headers.get("location") ?? "", origin).searchParams.get("oauthError"), "email");
    assert.ok(!getCookie(SESSION_COOKIE), "an unverified provider email must not authenticate");
    await assertPending();

    const accepted = await oauthCallback(true);
    assert.equal(accepted.headers.get("location"), origin + destination);
    const googleSession = getCookie(SESSION_COOKIE);
    assert.ok(googleSession, "the verified provider must sign in the existing owner");
    assert.equal(exchange.mock.callCount(), 2);
    assert.deepEqual((await accountRows()).rows, [{ id: pending.id, status: "active", password: false, verified: true }]);
    assert.deepEqual((await sessionMatches(oldSession, pending.id)).rows, [{ count: 0 }]);
    assert.deepEqual((await sessionMatches(googleSession, pending.id)).rows, [{ count: 1 }]);
    const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
    assert.deepEqual(snapshot.accounts.filter(account => account.userId === pending.id).map(account => [account.provider, account.providerSubject]), [["google", subject]]);
    assert.equal(snapshot.notifications.find(notice => notice.id === "existing-owner-notice")?.userId, pending.id);
    assert.equal(snapshot.verificationTokens.filter(token => token.userId === pending.id).length, 0);
    assert.equal(snapshot.passwordResetTokens.filter(token => token.userId === pending.id).length, 0);

    async function assertOldProofsDenied() {
      assert.equal(await viewer(oldSession), null);
      clearCookies();
      const password = await login(post("/api/auth/login", { email, password: pendingPassword }));
      assert.equal(password.status, 401);
      assert.equal(password.headers.has("set-cookie"), false);
      const activation = await activate(post("/api/auth/verify-email", { token: oldActivation }));
      assert.equal(activation.status, 400);
      assert.equal((await activation.json()).code, "VERIFICATION_TOKEN_INVALID");
      const recovery = await reset(post("/api/auth/password-reset/confirm", { token: oldReset, newPassword: randomUUID() }));
      assert.equal(recovery.status, 400);
    }

    await assertOldProofsDenied();
    await control.query(`DELETE FROM ${schema}.product_row_state`);
    await assertOldProofsDenied();
    const current = await viewer(googleSession);
    assert.equal(current.id, pending.id);
    assert.equal(current.nickname, pending.nickname);
    assert.equal((await viewer(peerSession)).id, peer.id);
    await editProductData(() => undefined);
    assert.equal(await viewer(oldSession), null);
    assert.equal((await viewer(googleSession)).id, pending.id);

    // A new proof issued to the now-verified mailbox may establish a password.
    const { token: freshReset } = await requestPasswordReset(email, true);
    assert.ok(freshReset, "old attempts must not prevent fresh recovery of the activated account");
    const chosenPassword = randomUUID();
    clearCookies();
    assert.equal((await reset(post("/api/auth/password-reset/confirm", { token: freshReset, newPassword: chosenPassword }))).status, 200);
    assert.equal(await viewer(googleSession), null);
    assert.equal((await viewer(peerSession)).id, peer.id);
    clearCookies();
    const fresh = await login(post("/api/auth/login", { email, password: chosenPassword }));
    assert.equal(fresh.status, 200);
    takeSetCookie(fresh);
    const passwordSession = getCookie(SESSION_COOKIE);
    assert.ok(passwordSession, "fresh recovery must let the same owner sign in by password");
    assert.equal((await viewer(passwordSession)).id, pending.id);

    await t.test("a subsequent verified Google email change invalidates only proofs for the replaced address", async t => {
      async function outstandingProofs(userId: string, inbox: string) {
        // The issuer gives us a valid historical verification link without
        // contacting a real mailbox or changing the active account's status.
        const verification = await issueEmailVerificationToken(userId);
        const recovery = (await requestPasswordReset(inbox)).token;
        assert.ok(recovery);
        return { verification, recovery };
      }

      async function assertProofsStillOpen(userId: string, proofs: Awaited<ReturnType<typeof outstandingProofs>>) {
        const data = await readPersistedProductSnapshot({ databaseOnly: true });
        const verification = data.verificationTokens.find(token => token.userId === userId && token.tokenHash === digest(proofs.verification));
        const recovery = data.passwordResetTokens.find(token => token.userId === userId && token.tokenHash === digest(proofs.recovery));
        assert.ok(verification && !verification.usedAt && Date.parse(verification.expiresAt) > Date.now());
        assert.ok(recovery && !recovery.usedAt && Date.parse(recovery.expiresAt) > Date.now());
      }

      // A callback can rotate a device session, but neither a repeat provider
      // link nor a real address change may write a full product checkpoint.
      await getPool().query("CREATE FUNCTION no_callback_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ " +
        "BEGIN RAISE EXCEPTION 'fixture forbids callback snapshot rewrite'; END $$");
      await getPool().query("CREATE TRIGGER no_callback_snapshot BEFORE INSERT OR UPDATE ON app_files " +
        "FOR EACH ROW WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION no_callback_snapshot()");
      const oldProofs = await outstandingProofs(pending.id, email);
      assert.ok(peer.email);
      const peerProofs = await outstandingProofs(peer.id, peer.email);
      assert.equal((await viewer(passwordSession)).email, email);
      assert.equal((await oauthCallback(true, passwordSession)).headers.get("location"), origin + destination);
      const sameAddressSession = getCookie(SESSION_COOKIE);
      assert.ok(sameAddressSession);
      assert.equal((await viewer(sameAddressSession)).email, email);
      await assertProofsStillOpen(pending.id, oldProofs);

      const newEmail = "moved@example.test";
      providerProfile = { ...providerProfile, email: newEmail };
      assert.equal((await oauthCallback(true, sameAddressSession)).headers.get("location"), origin + destination);
      const movedSession = getCookie(SESSION_COOKIE);
      assert.ok(movedSession);
      const moved = await viewer(movedSession);
      assert.equal(moved.id, pending.id);
      assert.equal(moved.email, newEmail);
      assert.equal((await viewer(peerSession)).email, peer.email);
      await assertProofsStillOpen(peer.id, peerProofs);

      await t.test("old verification and password reset links are both rejected after the move", async () => {
        clearCookies();
        const activation = await activate(post("/api/auth/verify-email", { token: oldProofs.verification }));
        const recovery = await reset(post("/api/auth/password-reset/confirm", {
          token: oldProofs.recovery, newPassword: randomUUID(),
        }));
        assert.deepEqual({ activation: activation.status, recovery: recovery.status }, { activation: 400, recovery: 400 });
        assert.equal((await activation.json()).code, "VERIFICATION_TOKEN_INVALID");
        assert.match((await recovery.json()).error, /invalid|expired/i);
        assert.equal((await viewer(movedSession)).email, newEmail);
      });

      await t.test("the new mailbox can recover the same account and the other learner keeps both proofs", async t => {
        // Keep the product's ordinary resend window in effect.
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
        assert.equal((await requestPasswordReset(email, true)).token, null);
        const newReset = (await requestPasswordReset(newEmail, true)).token;
        assert.ok(newReset);
        const newPassword = randomUUID();
        clearCookies();
        assert.equal((await reset(post("/api/auth/password-reset/confirm", { token: newReset, newPassword }))).status, 200);
        const signedIn = await login(post("/api/auth/login", { email: newEmail, password: newPassword }));
        assert.equal(signedIn.status, 200);
        takeSetCookie(signedIn);
        const token = getCookie(SESSION_COOKIE);
        assert.ok(token);
        const user = await viewer(token);
        assert.equal(user.id, pending.id);
        assert.equal(user.email, newEmail);
        assert.equal((await login(post("/api/auth/login", { email, password: newPassword }))).status, 401);
        assert.equal((await viewer(peerSession)).id, peer.id);
        await assertProofsStillOpen(peer.id, peerProofs);
      });

      await t.test("a staff-corrected email and its proofs survive a different Google profile email", async () => {
        const previous = "before-staff-correction@example.test";
        const corrected = "staff-corrected@example.test";
        providerProfile = { ...providerProfile, sub: "local-google-staff-case", email: previous };
        assert.equal((await oauthCallback(true)).headers.get("location"), origin + destination);
        const originalCookie = getCookie(SESSION_COOKIE);
        assert.ok(originalCookie);
        const owner = await viewer(originalCookie);
        assert.equal(owner.email, previous);
        const ownerId = owner.id as string;
        await getPool().query("ALTER TABLE app_files DISABLE TRIGGER no_callback_snapshot");
        // Model a completed staff correction without sending real notifications.
        await editProductData(data => {
          const user = data.users.find(user => user.id === ownerId);
          assert.ok(user);
          const record = { at: new Date().toISOString(), byId: "fixture-staff", byName: "Fixture Staff",
            reference: "Synthetic correction" };
          user.email = corrected;
          user.emailVerifiedAt = record.at;
          user.emailExemption = record;
          user.emailChange = { ...record, previousEmail: previous };
          data.sessions = data.sessions.filter(session => session.userId !== ownerId);
        });
        await getPool().query("ALTER TABLE app_files ENABLE TRIGGER no_callback_snapshot");
        const proofs = await outstandingProofs(ownerId, corrected);
        providerProfile = { ...providerProfile, email: "other-provider-address@example.test" };
        assert.equal((await oauthCallback(true)).headers.get("location"), origin + destination);
        const cookie = getCookie(SESSION_COOKIE);
        assert.ok(cookie);
        const user = await viewer(cookie);
        assert.equal(user.id, ownerId);
        assert.equal(user.email, corrected);
        await assertProofsStillOpen(ownerId, proofs);
      });
    });
    await t.test("repeated WeChat callbacks reuse the same unbound identity and welcome under snapshot write protection", async t => {
      process.env.WECHAT_APP_ID = "fixture-app";
      process.env.WECHAT_APP_SECRET = "fixture-secret";
      t.mock.method(globalThis, "fetch", async (input: URL) => {
        if (input.pathname.endsWith("/access_token")) {
          assert.equal(input.searchParams.get("code"), "fixture-wechat-code");
          return Response.json({ access_token: "fixture-access", openid: "fixture-open", unionid: "fixture-union" });
        }
        assert.equal(input.pathname, "/sns/userinfo");
        assert.equal(input.searchParams.get("openid"), "fixture-open");
        return Response.json({ openid: "fixture-open", unionid: "fixture-union", nickname: "Fixture Learner" });
      });
      const { GET: startWechat } = await import("@/app/api/auth/wechat/route");
      const { GET: callbackWechat } = await import("@/app/api/auth/wechat/callback/route");
      const visit = async () => {
        clearCookies();
        const launch = await startWechat(jsonRequest("GET", origin + "/api/auth/wechat?locale=en-GB"));
        const state = new URL(launch.headers.get("location")!).searchParams.get("state");
        takeSetCookie(launch);
        const cookie = getCookie(OAUTH_STATE_COOKIE);
        assert.ok(state && cookie);
        const request = new NextRequest(origin + "/api/auth/wechat/callback?code=fixture-wechat-code&state=" + state,
          { headers: { cookie: OAUTH_STATE_COOKIE + "=" + cookie } });
        assert.equal(new URL((await callbackWechat(request)).headers.get("location")!).pathname, "/en-GB/portal/bind-email");
      };
      await visit();
      await visit();
      const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
      const account = snapshot.accounts.filter(row => row.provider === "wechat" && row.providerSubject === "fixture-app:fixture-open");
      assert.equal(account.length, 1);
      const [{ userId }] = account;
      assert.equal(snapshot.users.find(row => row.id === userId)?.email, null);
      assert.equal(snapshot.notifications.filter(row => row.userId === userId && row.title === "Welcome to Learning Guide").length, 1);
    });
  } finally {
    clearCookies();
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
