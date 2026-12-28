import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import nodemailer from "nodemailer";
import { Client } from "pg";
import { POST as confirmBinding } from "@/app/api/auth/email-binding/confirm/route";
import { POST as requestBinding } from "@/app/api/auth/email-binding/request/route";
import { POST as confirmRecovery } from "@/app/api/auth/password-reset/confirm/route";
import { POST as requestRecovery } from "@/app/api/auth/password-reset/request/route";
import { GET as callbackWeChat } from "@/app/api/auth/wechat/callback/route";
import { GET as startWeChat } from "@/app/api/auth/wechat/route";
import { currentProductUserFromRequest, SESSION_COOKIE } from "@/services/productAuth";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { createSession, issueEmailVerificationToken, registerUser, verifyEmailToken } from "@/services/productStore";
import { OAUTH_STATE_COOKIE } from "@/services/oauthService";

const origin = "http://localhost:3000";
const destination = "/en-GB/account/my-learning?tab=courses";

function cookie(response: Response, name: string) {
  const key = name + "=";
  const found = response.headers.getSetCookie().find(value => value.startsWith(key));
  assert.ok(found, "Missing " + name + " cookie");
  return found.split(";")[0].slice(key.length);
}

function post(path: string, body: unknown, session?: string, ownerId?: string) {
  const headers = new Headers({ origin, "Content-Type": "application/json" });
  if (session) headers.set("cookie", SESSION_COOKIE + "=" + session);
  if (ownerId) headers.set("X-LG-Expected-User", encodeURIComponent(ownerId));
  return new Request(origin + path, { method: "POST", body: JSON.stringify(body), headers });
}

test("WeChat callback, email binding and recovery keep the authenticated mailbox owner", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const previous = { ...process.env };
  const schema = "binding_ownership_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path=" + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=3000");
  Object.assign(process.env, {
    APP_ENV: "DEV", DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    SMTP_HOST: "mail.example.test", SMTP_USER: "sender@example.test", SMTP_PASS: "fixture",
    EMAIL_VERIFICATION_REQUIRED: "1", NEXT_PUBLIC_APP_URL: origin, SESSION_SECRET: randomUUID(),
    WECHAT_APP_ID: "fixture-app", WECHAT_APP_SECRET: "fixture-secret", LOCAL_SOCIAL_LOGIN: "0",
  });

  const subjects = new Set(["standalone", "merge", "competing", "legacy", "compatibility"]);
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    assert.equal(input.hostname, "api.weixin.qq.com");
    if (input.pathname === "/sns/oauth2/access_token") {
      assert.equal(input.searchParams.get("appid"), "fixture-app");
      const subject = input.searchParams.get("code")?.replace(/^test-/, "");
      assert.ok(subject && subjects.has(subject));
      return Response.json({ access_token: "test-" + subject, openid: subject, unionid: "union-" + subject });
    }
    assert.equal(input.pathname, "/sns/userinfo");
    const subject = input.searchParams.get("openid");
    assert.ok(subject && subjects.has(subject));
    assert.equal(input.searchParams.get("access_token"), "test-" + subject);
    return Response.json({ openid: subject, unionid: "union-" + subject, nickname: "Fixture Learner" });
  });

  const mail = new Map<string, string[]>();
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(message: { to: string; text: string }) {
      const link = message.text.split("\n").find(line => line.startsWith(origin));
      assert.ok(link);
      const destination = new URL(link);
      const token = destination.searchParams.get("token");
      assert.ok(token);
      const key = (destination.pathname.endsWith("/reset-password") ? "recovery:" : "binding:") + message.to;
      mail.set(key, [...(mail.get(key) ?? []), token]);
      return { accepted: [message.to] };
    },
  }));

  async function loginWithWeChat(subject: string) {
    const start = await startWeChat(new Request(origin + "/api/auth/wechat?locale=en-GB&returnTo=" + encodeURIComponent(destination)));
    assert.equal(start.status, 307);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    assert.ok(state);
    const query = new URLSearchParams({ state, code: "test-" + subject });
    const callback = await callbackWeChat(new NextRequest(origin + "/api/auth/wechat/callback?" + query, {
      headers: { cookie: OAUTH_STATE_COOKIE + "=" + cookie(start, OAUTH_STATE_COOKIE) },
    }));
    assert.equal(callback.status, 303);
    const redirect = new URL(callback.headers.get("location")!);
    assert.equal(redirect.origin, origin);
    const session = cookie(callback, SESSION_COOKIE);
    const user = await viewer(session, true);
    assert.ok(user);
    return { session, user, redirect };
  }

  function viewer(session: string, allowBinding = false) {
    return currentProductUserFromRequest(post("/readback", {}, session), allowBinding);
  }

  async function sendLink(kind: "binding" | "recovery", email: string, session?: string, owner?: string) {
    const key = kind + ":" + email;
    const before = mail.get(key)?.length ?? 0;
    const route = kind === "binding" ? requestBinding : requestRecovery;
    const path = kind === "binding" ? "email-binding" : "password-reset";
    const response = await route(post("/api/auth/" + path + "/request", { email, locale: "en-GB" }, session, owner));
    assert.equal(response.status, 200);
    const messages = mail.get(key);
    assert.ok(messages, "No local test delivery for " + key);
    assert.equal(messages.length, before + 1);
    return messages[messages.length - 1];
  }

  function bind(token: string, session: string) {
    return confirmBinding(post("/api/auth/email-binding/confirm", { token, confirmed: true, locale: "en-GB" }, session));
  }

  function recover(token: string) {
    return confirmRecovery(post("/api/auth/password-reset/confirm", { token, newPassword: randomUUID() }));
  }

  async function association(subject: string) {
    return (await control.query(
      "SELECT id, user_id AS owner FROM auth_provider_identities WHERE provider='wechat' AND provider_subject=$1",
      ["fixture-app:" + subject],
    )).rows;
  }

  async function activeProofs(userId: string) {
    const result = await control.query<{ kind: string; token_hash: string; used_at: string | null }>(
      "SELECT 'reset' AS kind, token_hash, used_at FROM auth_password_resets WHERE user_id=$1 " +
      "UNION ALL SELECT 'verify', token_hash, used_at FROM auth_verification WHERE user_id=$1 ORDER BY kind, token_hash",
      [userId],
    );
    return result.rows.filter(row => !row.used_at);
  }

  try {
    await ensureSchema();
    for (const name of ["holder", "peer"]) {
      const user = await registerUser({ email: name + "@example.test", nickname: "Fixture Learner", password: randomUUID() });
      await verifyEmailToken(await issueEmailVerificationToken(user.id));
    }
    const { rows: identities } = await control.query<{ email: string; id: string }>(
      "SELECT email,id FROM auth_users WHERE email=ANY($1::text[]) ORDER BY email", [["holder@example.test", "peer@example.test"]],
    );
    assert.equal(identities.length, 2);
    const [holder, peer] = identities;
    const holderSession = (await createSession(holder.id)).token;
    const peerSession = (await createSession(peer.id)).token;
    await control.query("CREATE FUNCTION forbid_snapshot_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture forbids product snapshot rewrite'; END $$");
    await control.query("CREATE TRIGGER forbid_snapshot_write BEFORE INSERT OR UPDATE OR DELETE ON app_files FOR EACH ROW EXECUTE FUNCTION forbid_snapshot_write()");

    await t.test("binding a fresh address keeps the original WeChat account across callbacks", async () => {
      const first = await loginWithWeChat("standalone");
      assert.equal(first.redirect.pathname, "/en-GB/portal/bind-email");
      assert.equal(await viewer(first.session), null);
      const before = await association("standalone");
      assert.equal(before.length, 1);
      assert.equal(before[0].owner, first.user.id);
      const response = await bind(await sendLink("binding", "fresh@example.test", first.session, first.user.id), first.session);
      assert.equal(response.status, 200);
      const confirmed = await response.json();
      assert.equal(confirmed.merged, false);
      assert.equal(confirmed.sameUser, true);
      assert.equal((await viewer(first.session))?.id, first.user.id);
      const again = await loginWithWeChat("standalone");
      assert.equal(again.redirect.pathname + again.redirect.search, destination);
      assert.equal(again.user.id, first.user.id);
      assert.equal(again.user.email, "fresh@example.test");
      assert.deepEqual(await association("standalone"), before);
      assert.equal((await viewer(peerSession))?.id, peer.id);
    });

    await t.test("an existing mailbox keeps its identity and recovery proof through WeChat merge", async () => {
      const holderProof = await sendLink("recovery", holder.email);
      const peerProof = await sendLink("recovery", peer.email);
      const peerBefore = await activeProofs(peer.id);
      assert.equal(peerBefore[0]?.token_hash, hashToken(peerProof));

      const source = await loginWithWeChat("merge");
      const [sourceAccount] = await association("merge");
      assert.equal(sourceAccount.owner, source.user.id);
      const binding = await sendLink("binding", holder.email, source.session, source.user.id);
      const response = await bind(binding, source.session);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).merged, true);
      const mergedSession = cookie(response, SESSION_COOKIE);
      assert.equal((await viewer(mergedSession))?.id, holder.id);
      assert.equal(await viewer(source.session, true), null);
      assert.equal((await viewer(holderSession))?.id, holder.id);
      assert.deepEqual(await association("merge"), [{ ...sourceAccount, owner: holder.id }]);
      assert.equal((await activeProofs(holder.id))[0]?.token_hash, hashToken(holderProof));

      const replay = await bind(binding, peerSession);
      assert.equal(replay.status, 200);
      const replayBody = await replay.json();
      assert.equal(replayBody.alreadyBound, true);
      assert.equal(replayBody.sameUser, false);
      assert.equal(replay.headers.has("set-cookie"), false);

      const competing = await loginWithWeChat("competing");
      const another = await sendLink("binding", holder.email, competing.session, competing.user.id);
      const rejected = await bind(another, competing.session);
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).code, "account_conflict");
      assert.equal((await association("competing"))[0]?.owner, competing.user.id);

      const repeated = await loginWithWeChat("merge");
      assert.equal(repeated.user.id, holder.id);
      assert.equal(repeated.redirect.pathname + repeated.redirect.search, destination);
      assert.equal((await recover(holderProof)).status, 200);
      assert.equal((await recover(holderProof)).status, 400);
      for (const session of [holderSession, mergedSession, repeated.session]) assert.equal(await viewer(session), null);
      assert.equal((await viewer(peerSession))?.id, peer.id);
      assert.deepEqual(await activeProofs(peer.id), peerBefore);
      assert.deepEqual(await association("merge"), [{ ...sourceAccount, owner: holder.id }]);
    });

    async function replaceLegacyMailbox(subject: "legacy" | "compatibility", rowCoverage: boolean) {
      const existing = await loginWithWeChat(subject);
      const [account] = await association(subject);
      const oldEmail = subject + "-old@example.test";
      const newEmail = subject + "-new@example.test";
      await control.query("UPDATE auth_users SET email=$2 WHERE id=$1", [existing.user.id, oldEmail]);
      const recovery = await sendLink("recovery", oldEmail);
      const verification = await issueEmailVerificationToken(existing.user.id);
      const before = await activeProofs(existing.user.id);
      assert.deepEqual(before.map(row => [row.kind, row.token_hash]), [
        ["reset", hashToken(recovery)], ["verify", hashToken(verification)],
      ]);
      const binding = await sendLink("binding", newEmail, existing.session, existing.user.id);
      if (!rowCoverage) {
        await control.query("ALTER TABLE app_files DISABLE TRIGGER forbid_snapshot_write");
        await control.query("UPDATE product_row_state SET auth_reset_ready=false");
      }
      try {
        assert.equal((await bind(binding, existing.session)).status, 200);
      } finally {
        if (!rowCoverage) await control.query("ALTER TABLE app_files ENABLE TRIGGER forbid_snapshot_write");
      }

      assert.equal((await viewer(existing.session))?.email, newEmail);
      assert.deepEqual(await association(subject), [account]);
      assert.deepEqual((await activeProofs(existing.user.id)).map(row => row.kind), [],
        "replacing the mailbox must close both earlier forms of proof");
      assert.equal((await recover(recovery)).status, 400);
      assert.equal((await viewer(peerSession))?.id, peer.id);
    }

    await t.test("changing a historical unverified WeChat address closes its old mailbox proofs", async () => {
      await replaceLegacyMailbox("legacy", true);
    });
    await t.test("the same mailbox change closes old proofs when recovery row coverage is unavailable", async () => {
      await replaceLegacyMailbox("compatibility", false);
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = previous;
  }
});
