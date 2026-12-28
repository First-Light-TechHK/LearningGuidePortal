import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import nodemailer from "nodemailer";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE, clearCookies, getCookie, installNextHeadersMock, jsonRequest, setCookie, takeSetCookie } from "../harness";

const origin = "http://localhost:3000";
const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0";
const mobile = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1";

test("PostgreSQL auth routes preserve consent, one-time activation and session isolation", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "auth_journey_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=1500`);
  Object.assign(process.env, {
    APP_ENV: "DEV", DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres",
    EMAIL_VERIFICATION_REQUIRED: "1", SMTP_HOST: "localhost", SMTP_USER: "sender@example.test", SMTP_PASS: randomUUID(),
    SMTP_FROM: "sender@example.test", NEXT_PUBLIC_APP_URL: origin, SESSION_SECRET: randomUUID(),
  });
  const deliveries: { to: string; link: URL }[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(mail: { to: string; text: string }) {
      const link = mail.text.match(/^https?:\/\/[^\s]+$/m)?.[0];
      assert.ok(link, "the delivered verification mail must contain a link");
      deliveries.push({ to: mail.to, link: new URL(link) });
      return { accepted: [mail.to] };
    },
  }));
  installNextHeadersMock();
  clearCookies();
  try {
    const { editProductData, readProductData } = await import("@/repositories/productRepository");
    const { getUserById, getUserBySessionToken, registerUser } = await import("@/services/productStore");
    const { interactionUser } = await import("@/services/notifications/interactions");
    const { POST: checkEmail } = await import("@/app/api/auth/check-email/route");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: resend } = await import("@/app/api/auth/resend-verification/route");
    const { POST: activate } = await import("@/app/api/auth/verify-email/route");
    const { POST: login } = await import("@/app/api/auth/login/route");
    const { GET: me, PATCH: completeDevice } = await import("@/app/api/auth/me/route");
    const { POST: logout } = await import("@/app/api/auth/logout/route");
    const request = (action: string, body?: unknown, agent = desktop) =>
      jsonRequest("POST", `${origin}/api/auth/${action}`, body, { "user-agent": agent });
    const email = "journey@example.test", password = randomUUID();
    const otherUserId = "journey-peer", otherToken = randomUUID();
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const createdAt = "2025-01-01T00:00:00.000Z";
    const expiresAt = "2099-01-01T00:00:00.000Z";
    const userInput = { email, password, nickname: "Journey Learner", locale: "en-GB" as const, returnTo: "/en-GB/account/my-learning" };

    await ensureSchema();
    await editProductData(data => {
      data.users.push({ id: otherUserId, email: "peer@example.test", nickname: "Peer Learner", locale: "en-GB",
        status: "active", role: "student", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
      data.sessions.push({ id: "journey-peer-session", userId: otherUserId,
        tokenHash: digest(otherToken), createdAt, expiresAt,
        device: { type: "pc", browser: "Chrome", system: "Windows", countryCode: null } });
      data.notifications.push({ id: "journey-peer-notice", userId: otherUserId, title: "Peer notice", body: "Independent fixture",
        readAt: null, createdAt });
    });

    async function withLegacyTablesBlocked<T>(operation: () => Promise<T>, tables: "snapshot" | "all" = "all") {
      await control.query("BEGIN");
      try {
        await control.query("SET LOCAL lock_timeout = '1500ms'");
        const sources = tables === "all" ? `${schema}.app_files, ${schema}.orm_rows` : `${schema}.app_files`;
        await control.query(`LOCK TABLE ${sources} IN ACCESS EXCLUSIVE MODE`);
        // Unrelated account and session writes must not hold up this learner.
        await control.query(`SELECT id FROM ${schema}.auth_users WHERE id=$1 FOR UPDATE`, [otherUserId]);
        await control.query(`SELECT id FROM ${schema}.auth_sessions WHERE user_id=$1 FOR UPDATE`, [otherUserId]);
        return await operation();
      } finally {
        await control.query("ROLLBACK");
      }
    }

    async function cookieUser(token?: string) {
      clearCookies();
      if (token) setCookie(SESSION_COOKIE, token);
      const response = await me();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const { user } = await response.json();
      if (user) assert.equal("passwordHash" in user, false);
      return user?.id ?? null;
    }

    async function expectFailure(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
      assert.equal(response.headers.has("set-cookie"), false);
    }

    async function signedInToken(response: Response) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.ok(response.headers.get("set-cookie")?.includes("HttpOnly"));
      assert.equal((await response.json()).data.user.id, userId);
      clearCookies();
      takeSetCookie(response);
      const token = getCookie(SESSION_COOKIE);
      assert.ok(token, "password login must issue a session cookie");
      return token;
    }

    async function emailState(address = email) {
      const response = await checkEmail(request("check-email", { email: address }));
      assert.equal(response.status, 200);
      return (await response.json()).data;
    }

    async function peerRows() {
      return (await control.query(`
        SELECT 'auth_users' AS source, u.id, md5(to_jsonb(u)::text) AS digest
          FROM ${schema}.auth_users u WHERE u.id = $1
        UNION ALL SELECT 'auth_sessions', s.id, md5(to_jsonb(s)::text)
          FROM ${schema}.auth_sessions s WHERE s.user_id = $1
        UNION ALL SELECT 'auth_verification', v.id, md5(to_jsonb(v)::text)
          FROM ${schema}.auth_verification v WHERE v.user_id = $1
        UNION ALL SELECT 'orm:' || table_name, id, md5(payload::text)
          FROM ${schema}.orm_rows
          WHERE table_name = 'notifications' AND payload->>'userId' = $1
        ORDER BY 1, 2`, [otherUserId])).rows;
    }

    async function persistedAccount(address = email) {
      return (await control.query(`SELECT id, status, email_verified_at FROM ${schema}.auth_users WHERE email = $1`, [address])).rows;
    }

    async function expectActivationCoverage() {
      const result = await control.query(`SELECT auth_ready, registration_rows, notice_rows
        FROM ${schema}.product_row_state WHERE singleton`);
      assert.deepEqual(result.rows, [{ auth_ready: true, registration_rows: true, notice_rows: true }]);
    }

    async function welcomeCount(userId: string) {
      const { rows } = await control.query(`SELECT count(*)::int AS total FROM ${schema}.orm_rows
        WHERE table_name='notifications' AND payload->>'userId'=$1 AND payload->>'title'='Welcome to Learning Guide'
          AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb`, [userId]);
      return rows[0].total;
    }

    async function expectSessions(userId: string, expected: ReadonlyArray<{ type: string; token: string }>) {
      const { rows } = await control.query(`SELECT device->>'type' AS type, token_hash
        FROM ${schema}.auth_sessions WHERE user_id = $1 ORDER BY 1`, [userId]);
      assert.deepEqual(rows.map(row => row.type), expected.map(session => session.type));
      assert.ok(rows.every((row, index) => row.token_hash === digest(expected[index].token)), "the persisted sessions must match the surviving cookies");
    }

    async function snapshotHasSession(token: string) {
      const { rows } = await control.query(`SELECT EXISTS (
        SELECT 1 FROM ${schema}.app_files f
          CROSS JOIN LATERAL jsonb_array_elements(f.content::jsonb->'sessions') AS candidate(payload)
        WHERE f.path = 'learning_guide/product.json' AND f.storage = 'db' AND candidate.payload->>'tokenHash' = $1
      ) AS present`, [digest(token)]);
      return rows[0].present;
    }

    const coverage = await control.query(`SELECT auth_ready FROM ${schema}.product_row_state WHERE singleton`);
    assert.deepEqual(coverage.rows, [{ auth_ready: true }]);
    const peerBefore = await peerRows();
    for (const source of ["auth_users", "auth_sessions", "orm:notifications"]) {
      assert.equal(peerBefore.some(row => row.source === source), true, `missing peer fixture in ${source}`);
    }
    assert.equal(await cookieUser(otherToken), otherUserId);
    clearCookies();

    // Missing consent, or a value that merely looks true, creates no identity or mail.
    await expectFailure(await register(request("register", userInput)), 400, "REGISTRATION_CONSENT_REQUIRED");
    await expectFailure(await register(request("register", { ...userInput, termsAccepted: "true" })), 400, "REGISTRATION_CONSENT_REQUIRED");
    assert.deepEqual(await withLegacyTablesBlocked(() => emailState()), { exists: false, pending: false, retryAfter: 0 });
    assert.deepEqual(await persistedAccount(), []);
    assert.equal(deliveries.length, 0);

    // The blocked tables separate canonical signup and mail preparation
    // from activation, whose welcome notification still reads legacy rows.
    const registration = await withLegacyTablesBlocked(() =>
      register(request("register", { ...userInput, termsAccepted: true })));
    assert.equal(registration.status, 200);
    assert.equal(registration.headers.has("set-cookie"), false);
    const registered = (await registration.json()).data;
    const userId: string = registered.user.id;
    assert.ok(userId);
    assert.ok(userId !== otherUserId);
    assert.equal(registered.user.status, "pending");
    assert.equal(registered.user.emailVerifiedAt, null);
    assert.equal("passwordHash" in registered.user, false);
    assert.equal(registered.verificationRequired, true);
    assert.equal(deliveries.length, 1);
    const { to, link } = deliveries[0];
    assert.equal(to, email);
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, "/en-GB/portal/verify-email");
    assert.equal(link.searchParams.get("returnTo"), userInput.returnTo);
    const token = link.searchParams.get("token");
    assert.ok(token, "the controlled mailbox must contain the verification token");
    assert.ok(!JSON.stringify(registered).includes(token));
    const issuedLink = async () => (await control.query(`
      SELECT user_id, used_at, token_hash = $2 AS matches FROM ${schema}.auth_verification WHERE user_id = $1`,
    [userId, digest(token)])).rows;
    assert.deepEqual(await persistedAccount(), [{ id: userId, status: "pending", email_verified_at: null }]);
    assert.deepEqual(await issuedLink(), [{ user_id: userId, used_at: null, matches: true }]);
    await withLegacyTablesBlocked(async () => {
      const pending = await emailState();
      assert.equal(pending.exists, true);
      assert.equal(pending.pending, true);
      assert.ok(pending.retryAfter > 0);
      assert.equal(await cookieUser(), null);
      await expectFailure(await login(request("login", { email, password })), 401, "AUTHENTICATION_FAILED");
      const duplicate = await register(request("register", { ...userInput, email: email.toUpperCase(), termsAccepted: true }));
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.headers.has("set-cookie"), false);
      await expectFailure(await resend(request("resend-verification", { email })), 429, "VERIFICATION_RATE_LIMITED");
    });
    assert.equal(deliveries.length, 1);
    await expectSessions(userId, []);

    await t.test("a mailed link activates once while the product snapshot is blocked", async () => {
      await expectActivationCoverage();
      assert.equal(await welcomeCount(userId), 0);
      // Both requests may reach the real activation handler; redemption has a single winner.
      const activations = await withLegacyTablesBlocked(() => Promise.all([
        activate(request("verify-email", { token })), activate(request("verify-email", { token })),
      ]), "snapshot");
      assert.deepEqual(activations.map(response => response.status).sort(), [200, 400]);
      for (const response of activations) {
        if (response.status === 400) await expectFailure(response, 400, "VERIFICATION_TOKEN_INVALID");
        else {
          assert.equal(response.headers.has("set-cookie"), false);
          const { user } = (await response.json()).data;
          assert.equal(user.id, userId);
          assert.equal(user.status, "active");
          assert.ok(user.emailVerifiedAt);
        }
      }
      assert.deepEqual(await withLegacyTablesBlocked(() => emailState()), { exists: true, pending: false, retryAfter: 0 });
      const active = await persistedAccount();
      assert.equal(active.length, 1);
      assert.equal(active[0].id, userId);
      assert.equal(active[0].status, "active");
      assert.ok(active[0].email_verified_at);
      const consumed = await issuedLink();
      assert.equal(consumed.length, 1);
      assert.equal(consumed[0].matches, true);
      assert.ok(consumed[0].used_at);
      assert.equal(await cookieUser(), null);
      await expectSessions(userId, []);
      assert.equal(await welcomeCount(userId), 1);
      assert.deepEqual(await peerRows(), peerBefore);
    });
    await expectFailure(await login(request("login", { email, password: password + "x" })), 401, "AUTHENTICATION_FAILED");
    await expectSessions(userId, []);

    const firstDesktop = await withLegacyTablesBlocked(async () => {
      const rawDesktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
      const signedIn = await signedInToken(await login(request("login", { email: ` ${email.toUpperCase()} `, password }, rawDesktop)));
      const current = await me();
      assert.equal(current.status, 200);
      const { user, deviceCompletion } = await current.json();
      assert.equal(user.id, userId);
      assert.equal(deviceCompletion?.labels.browser, null);
      const device = { type: "pc", system: "Windows", browser: "Chrome" };
      const completed = await completeDevice(jsonRequest("PATCH", `${origin}/api/auth/me`, {
        proof: deviceCompletion.proof, browserDevice: device,
      }));
      assert.equal(completed.status, 204);
      assert.equal((await (await me()).json()).deviceCompletion, undefined);
      assert.equal((await interactionUser(signedIn))?.id, userId);
      return signedIn;
    });
    assert.equal(await cookieUser(firstDesktop), userId);
    assert.equal((await getUserBySessionToken(firstDesktop))?.id, userId);
    assert.equal((await getUserById(userId))?.id, userId);
    clearCookies();
    const phone = await withLegacyTablesBlocked(async () => {
      const signedIn = await signedInToken(await login(request("login", { email, password }, mobile)));
      assert.equal(await cookieUser(signedIn), userId);
      assert.equal(await cookieUser(firstDesktop), userId);
      clearCookies();
      return signedIn;
    });

    // Losing projection coverage must still expose committed users and sessions.
    await control.query(`DELETE FROM ${schema}.product_row_state`);
    assert.equal((await getUserById(userId))?.status, "active");
    assert.equal(await cookieUser(firstDesktop), userId);
    assert.equal(await cookieUser(phone), userId);
    clearCookies();

    // Put still-live sessions through an aggregate writer before replacement and logout.
    await editProductData(() => undefined);
    assert.equal(await snapshotHasSession(firstDesktop), true);
    const { winner, loser } = await withLegacyTablesBlocked(async () => {
      const desktopLogins = await Promise.all([
        login(request("login", { email, password })), login(request("login", { email, password })),
      ]);
      const [deskA, deskB] = [await signedInToken(desktopLogins[0]), await signedInToken(desktopLogins[1])];
      assert.ok(deskA !== deskB, "concurrent issuance must not share cookies");
      const aUser = await cookieUser(deskA), bUser = await cookieUser(deskB);
      assert.ok((aUser === userId && bUser === null) || (bUser === userId && aUser === null), "exactly one desktop cookie may authenticate");
      const winner = aUser === userId ? deskA : deskB;
      const loser = aUser === userId ? deskB : deskA;
      assert.equal(await cookieUser(firstDesktop), null);
      assert.equal(await getUserBySessionToken(firstDesktop), null);
      assert.equal(await interactionUser(firstDesktop), null);
      assert.equal(await interactionUser(loser), null);
      assert.equal((await interactionUser(winner))?.id, userId);
      assert.equal((await interactionUser(phone))?.id, userId);
      assert.equal(await cookieUser(phone), userId);
      assert.equal(await cookieUser(otherToken), otherUserId);
      return { winner, loser };
    });
    assert.equal(await snapshotHasSession(firstDesktop), true, "the stale snapshot still contains the replaced desktop session");
    await expectSessions(userId, [{ type: "mobile", token: phone }, { type: "pc", token: winner }]);
    assert.deepEqual(await peerRows(), peerBefore);

    await editProductData(() => undefined);
    assert.equal(await snapshotHasSession(winner), true);
    assert.equal(await cookieUser(winner), userId);
    const signedOut = await withLegacyTablesBlocked(async () => {
      const response = await logout(request("logout"));
      assert.equal(response.status, 200);
      assert.equal(await cookieUser(winner), null);
      assert.equal(await interactionUser(winner), null);
      return response;
    });
    takeSetCookie(signedOut);
    assert.ok(!getCookie(SESSION_COOKIE), "logout must clear the presented cookie");
    assert.equal(await cookieUser(winner), null);
    assert.equal(await snapshotHasSession(winner), true, "the stale snapshot still contains the signed-out desktop session");
    await expectSessions(userId, [{ type: "mobile", token: phone }]);
    assert.equal((await withLegacyTablesBlocked(() => logout(request("logout")))).status, 200);
    clearCookies();
    await expectFailure(await activate(request("verify-email", { token })), 400, "VERIFICATION_TOKEN_INVALID");

    await control.query(`DELETE FROM ${schema}.product_row_state`);
    assert.equal(await cookieUser(winner), null);
    assert.equal(await interactionUser(winner), null);
    assert.equal(await cookieUser(phone), userId);
    assert.equal((await interactionUser(phone))?.id, userId);
    await editProductData(() => undefined);
    assert.equal(await cookieUser(firstDesktop), null);
    assert.equal(await cookieUser(loser), null);
    assert.equal(await cookieUser(winner), null);
    assert.equal(await cookieUser(phone), userId);
    assert.equal(await cookieUser(otherToken), otherUserId);
    assert.deepEqual(await peerRows(), peerBefore);
    const state = await readProductData();
    assert.deepEqual(state.users.filter(user => user.email === email).map(user => [user.id, user.status]), [[userId, "active"]]);
    assert.equal(state.notifications.filter(notice => notice.userId === userId && notice.title === "Welcome to Learning Guide").length, 1);
    assert.equal(state.sessions.filter(session => session.userId === userId).length, 1);
    await expectSessions(userId, [{ type: "mobile", token: phone }]);

    await t.test("password recovery consumes only the delivered link and retires the existing phone", async () => {
      const { POST: forgot } = await import("@/app/api/auth/password-reset/request/route");
      const { POST: confirm } = await import("@/app/api/auth/password-reset/confirm/route");
      const sent = deliveries.length;
      clearCookies();
      const next = randomUUID();
      await withLegacyTablesBlocked(async () => {
        for (const address of [email, email, "unknown@example.test"]) {
          const response = await forgot(request("password-reset/request", { email: address, returnTo: userInput.returnTo }));
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { ok: true, accepted: true, retryAfter: 60 });
        }
        assert.equal(deliveries.length, sent + 1);
        const mail = deliveries[sent];
        assert.equal(mail.to, email);
        assert.equal(mail.link.pathname, "/en-GB/portal/reset-password");
        assert.equal(mail.link.searchParams.get("returnTo"), userInput.returnTo);
        const token = mail.link.searchParams.get("token");
        assert.ok(token);
        const exchange = () => confirm(request("password-reset/confirm", { token, newPassword: next }));
        assert.equal((await exchange()).status, 200);
        assert.equal((await exchange()).status, 400);
        assert.equal(await cookieUser(phone), null);
        assert.equal(await cookieUser(otherToken), otherUserId);
        clearCookies();
        assert.equal((await login(request("login", { email, password }))).status, 401);
        await signedInToken(await login(request("login", { email, password: next })));
      });
      const check = await control.query(`SELECT used_at IS NOT NULL AS consumed FROM ${schema}.auth_password_resets WHERE user_id=$1`, [userId]);
      assert.deepEqual(check.rows, [{ consumed: true }]);
      assert.deepEqual(await peerRows(), peerBefore);
      const checkpoint = await readProductData();
      assert.ok(checkpoint.passwordResetTokens.find(link => link.userId === userId)?.usedAt);
    });

    await t.test("explicit resend replaces the mailed proof without using legacy aggregate storage", async subtest => {
      const address = "journey-resend@example.test";
      const sent = deliveries.length;
      const clock = Date.now();
      subtest.mock.timers.enable({ apis: ["Date"], now: clock });
      await expectActivationCoverage();
      // Resend does not read or write notifications, even when their coverage is absent.
      await control.query(`UPDATE ${schema}.product_row_state SET notice_rows=false WHERE singleton`);
      try {
        const pending = await withLegacyTablesBlocked(async () => {
          clearCookies();
          const first = await register(request("register", { ...userInput, email: address, termsAccepted: true }));
          assert.equal(first.status, 200);
          assert.equal(first.headers.has("set-cookie"), false);
          const { user } = (await first.json()).data;
          assert.equal(user.status, "pending");
          assert.equal(deliveries.length, sent + 1);
          subtest.mock.timers.setTime(clock + 60_000);
          assert.deepEqual(await emailState(address), { exists: true, pending: true, retryAfter: 0 });
          const response = await resend(request("resend-verification", { email: address, returnTo: userInput.returnTo }));
          assert.equal(response.status, 200);
          assert.equal(response.headers.has("set-cookie"), false);
          assert.deepEqual((await response.json()).data, { accepted: true, retryAfter: 60 });
          assert.equal((await emailState(address)).retryAfter, 60);
          return user;
        });

        assert.equal(deliveries.length, sent + 2);
        const [initial, resent] = deliveries.slice(sent);
        assert.equal(initial.to, address);
        assert.equal(resent.to, address);
        assert.equal(resent.link.searchParams.get("returnTo"), userInput.returnTo);
        const initialProof = initial.link.searchParams.get("token");
        const resentProof = resent.link.searchParams.get("token");
        assert.ok(initialProof && resentProof && initialProof !== resentProof);
        const { rows } = await control.query(`
          SELECT token_hash=$2 AS initial, token_hash=$3 AS resent, used_at IS NOT NULL AS used, delivery_pending
          FROM ${schema}.auth_verification WHERE user_id=$1 ORDER BY created_at`,
        [pending.id, digest(initialProof), digest(resentProof)]);
        assert.deepEqual(rows, [
          { initial: true, resent: false, used: true, delivery_pending: false },
          { initial: false, resent: true, used: false, delivery_pending: false },
        ]);
        assert.deepEqual(await persistedAccount(address), [{ id: pending.id, status: "pending", email_verified_at: null }]);
        await expectSessions(pending.id, []);
        assert.equal(await welcomeCount(pending.id), 0);
        assert.deepEqual(await peerRows(), peerBefore);
      } finally {
        await control.query(`UPDATE ${schema}.product_row_state SET notice_rows=true WHERE singleton`);
      }
    });

    await t.test("non-managed registration without email verification completes with the product snapshot blocked", async () => {
      const verificationSetting = process.env.EMAIL_VERIFICATION_REQUIRED;
      const localEmail = "local-signup@example.test", sent = deliveries.length;
      await expectActivationCoverage();
      assert.deepEqual(await persistedAccount(localEmail), []);
      clearCookies();
      process.env.EMAIL_VERIFICATION_REQUIRED = "0";
      try {
        const localInput = { ...userInput, email: localEmail, password: randomUUID(), termsAccepted: true };
        const { localUserId, localToken, verifiedAt } = await withLegacyTablesBlocked(async () => {
          const response = await register(request("register", localInput));
          assert.equal(response.status, 200);
          const body = await response.json();
          assert.equal(body.data.verificationRequired, false);
          const user = body.data.user;
          assert.equal(user.email, localEmail);
          assert.equal(user.status, "active");
          assert.ok(user.emailVerifiedAt);
          assert.equal("passwordHash" in user, false);
          takeSetCookie(response);
          const cookie = getCookie(SESSION_COOKIE);
          assert.ok(cookie, "automatic activation must sign in the new local learner");
          assert.equal(await cookieUser(cookie), user.id);
          clearCookies();
          const duplicate = await register(request("register", localInput));
          assert.equal(duplicate.status, 200);
          assert.equal((await duplicate.json()).data.existingActiveEmail, true);
          assert.equal(duplicate.headers.has("set-cookie"), false);
          return { localUserId: user.id, localToken: cookie, verifiedAt: user.emailVerifiedAt };
        }, "snapshot");
        assert.deepEqual(await persistedAccount(localEmail), [{ id: localUserId, status: "active", email_verified_at: verifiedAt }]);
        await expectSessions(localUserId, [{ type: "pc", token: localToken }]);
        assert.equal(await welcomeCount(localUserId), 1);
        assert.equal(deliveries.length, sent);
        assert.deepEqual(await peerRows(), peerBefore);
      } finally {
        process.env.EMAIL_VERIFICATION_REQUIRED = verificationSetting;
        clearCookies();
      }
    });

    await t.test("local signup rolls back on session insertion failure and immediately permits the same signup", async () => {
      const verificationSetting = process.env.EMAIL_VERIFICATION_REQUIRED;
      const failedEmail = "signup-session-fault@example.test";
      const input = { ...userInput, email: failedEmail, password: randomUUID(), termsAccepted: true };
      const pendingInput = { ...input, email: "signup-awaiting-mail@example.test", password: randomUUID() };
      await expectActivationCoverage();
      clearCookies();
      try {
        process.env.EMAIL_VERIFICATION_REQUIRED = "1";
        const pendingResponse = await register(request("register", pendingInput));
        assert.equal(pendingResponse.status, 200);
        const pending = (await pendingResponse.json()).data.user;
        assert.equal(pending.status, "pending");
        assert.equal(pendingResponse.headers.has("set-cookie"), false);

        process.env.EMAIL_VERIFICATION_REQUIRED = "0";
        const sent = deliveries.length;
        const counts = async () => (await control.query(`SELECT
          (SELECT count(*)::int FROM ${schema}.auth_users) AS users,
          (SELECT count(*)::int FROM ${schema}.auth_verification) AS proofs,
          (SELECT count(*)::int FROM ${schema}.auth_sessions) AS sessions,
          (SELECT count(*)::int FROM ${schema}.orm_rows WHERE table_name='notifications') AS notices`)).rows[0];
        const before = await counts();
        const duplicate = await register(request("register", pendingInput));
        assert.equal(duplicate.status, 200);
        assert.equal((await duplicate.json()).data.verificationRequired, true);
        assert.equal(duplicate.headers.has("set-cookie"), false);
        assert.deepEqual(await persistedAccount(pendingInput.email), [{ id: pending.id, status: "pending", email_verified_at: null }]);
        await expectSessions(pending.id, []);
        assert.equal(await welcomeCount(pending.id), 0);
        assert.deepEqual(await counts(), before);

        // A sequence records that the app attempted this insertion even when the transaction rolls back.
        await control.query(`
          CREATE SEQUENCE ${schema}.signup_session_fault_hits;
          CREATE FUNCTION ${schema}.fail_test_signup_session() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF EXISTS (SELECT 1 FROM ${schema}.auth_users WHERE id=NEW.user_id AND email='signup-session-fault@example.test') THEN
              PERFORM nextval('${schema}.signup_session_fault_hits');
              RAISE EXCEPTION 'Synthetic signup session failure' USING ERRCODE='23514';
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER fail_test_signup_session BEFORE INSERT ON ${schema}.auth_sessions
            FOR EACH ROW EXECUTE FUNCTION ${schema}.fail_test_signup_session();`);
        try {
          await expectFailure(await register(request("register", input)), 400, "REGISTRATION_FAILED");
          const fault = await control.query(`SELECT is_called FROM ${schema}.signup_session_fault_hits`);
          assert.deepEqual(fault.rows, [{ is_called: true }]);
        } finally {
          await control.query(`DROP TRIGGER fail_test_signup_session ON ${schema}.auth_sessions;
            DROP FUNCTION ${schema}.fail_test_signup_session();
            DROP SEQUENCE ${schema}.signup_session_fault_hits;`);
        }
        assert.deepEqual(await persistedAccount(failedEmail), [], "failed signup must leave no account");
        assert.deepEqual(await counts(), before, "failed signup must leave no verification, notification or session");
        assert.equal(deliveries.length, sent);

        const retry = await register(request("register", input));
        assert.equal(retry.status, 200);
        const { user, verificationRequired } = (await retry.json()).data;
        assert.equal(verificationRequired, false);
        assert.equal(user.status, "active");
        assert.equal(user.email, failedEmail);
        assert.ok(user.emailVerifiedAt);
        takeSetCookie(retry);
        const cookie = getCookie(SESSION_COOKIE);
        assert.ok(cookie, "immediate retry after the rolled-back failure must sign in");
        assert.equal(await cookieUser(cookie), user.id);
        await expectSessions(user.id, [{ type: "pc", token: cookie }]);
        assert.equal(await welcomeCount(user.id), 1);
        assert.equal(deliveries.length, sent);
        assert.deepEqual(await peerRows(), peerBefore);
      } finally {
        process.env.EMAIL_VERIFICATION_REQUIRED = verificationSetting;
        clearCookies();
      }
    });

    await t.test("legacy verification documents preserve pending-only service registration and prevent premature HTTP access", async () => {
      const verificationSetting = process.env.EMAIL_VERIFICATION_REQUIRED;
      const sent = deliveries.length;
      const serviceInput = { ...userInput, email: "legacy-doc-service@example.test", password: randomUUID(), termsAccepted: true };
      clearCookies();
      await control.query(`SET search_path TO ${schema}`);
      await control.query("SELECT auth_export_legacy()");
      await control.query(`INSERT INTO orm_rows (table_name, id, payload)
        VALUES ('doc:verificationTokens','verificationTokens','[]'::jsonb)`);
      try {
        process.env.EMAIL_VERIFICATION_REQUIRED = "0";
        const pending = await registerUser(serviceInput);
        assert.equal(pending.status, "pending");
        assert.equal(pending.emailVerifiedAt, null);
        assert.equal((await getUserById(pending.id))?.status, "pending");
        const duplicate = await register(request("register", serviceInput));
        assert.equal(duplicate.status, 200);
        assert.equal((await duplicate.json()).data.verificationRequired, true);
        assert.equal(duplicate.headers.has("set-cookie"), false);
        await expectFailure(await login(request("login", serviceInput)), 401, "AUTHENTICATION_FAILED");

        const newInput = { ...serviceInput, email: "legacy-doc-http@example.test" };
        for (const setting of ["0", "1"]) {
          process.env.EMAIL_VERIFICATION_REQUIRED = setting;
          await expectFailure(await register(request("register", newInput)), 400, "REGISTRATION_FAILED");
        }

        const data = await readProductData();
        assert.deepEqual(data.users.filter(user => user.email === serviceInput.email)
          .map(user => [user.id, user.status, user.emailVerifiedAt]), [[pending.id, "pending", null]]);
        assert.equal(data.users.some(user => user.email === newInput.email), false);
        assert.equal(data.sessions.some(session => session.userId === pending.id), false);
        assert.equal(data.verificationTokens.some(proof => proof.userId === pending.id), false);
        assert.equal(await welcomeCount(pending.id), 0);
        assert.equal(deliveries.length, sent);
        assert.deepEqual((await control.query(`SELECT payload FROM orm_rows
          WHERE table_name='doc:verificationTokens' AND id='verificationTokens'`)).rows, [{ payload: [] }]);
      } finally {
        process.env.EMAIL_VERIFICATION_REQUIRED = verificationSetting;
        clearCookies();
      }
    });
  } finally {
    clearCookies();
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
