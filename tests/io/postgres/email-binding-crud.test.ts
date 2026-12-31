import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import nodemailer from "nodemailer";
import { Client } from "pg";
import { POST as confirm } from "@/app/api/auth/email-binding/confirm/route";
import { POST as requestBinding } from "@/app/api/auth/email-binding/request/route";
import { readPersistedProductSnapshot, editProductData } from "@/repositories/productRepository";
import { currentProductUserFromRequest, SESSION_COOKIE } from "@/services/productAuth";
import { getPendingEmailBinding } from "@/services/productStore";
import { hashToken } from "@/services/productIdentity";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

const origin = "http://localhost:3000";
const createdAt = "2026-01-01T00:00:00.000Z";
const expiresAt = "2099-01-01T00:00:00.000Z";

function post(url: string, body: unknown, session?: string, expected?: string) {
  const headers = new Headers({ origin, "Content-Type": "application/json" });
  if (session) headers.set("cookie", SESSION_COOKIE + "=" + session);
  if (expected) headers.set("X-LG-Expected-User", expected);
  return new Request(origin + url, { method: "POST", headers, body: JSON.stringify(body) });
}

test("binding routes persist exact mail attempts, owner changes and merge results by key", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "binding_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path=" + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=3000");
  Object.assign(process.env, {
    APP_ENV: "DEV", DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres",
    SMTP_HOST: "mail.example.test", SMTP_USER: "sender@example.test", SMTP_PASS: "fixture", NEXT_PUBLIC_APP_URL: origin,
  });
  const inbox = new Map<string, string>();
  let finishDelivery: (() => void) | undefined;
  const entered = Promise.withResolvers<void>();
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(mail: { to: string; text: string }) {
      const url = mail.text.split("\n").find(line => line.startsWith(origin));
      assert.ok(url);
      const token = new URL(url).searchParams.get("token");
      assert.ok(token);
      inbox.set(mail.to, token);
      if (mail.to === "failed@example.test") throw new Error("fixture delivery failed");
      if (mail.to === "slow@example.test") {
        await new Promise<void>(resolve => { finishDelivery = resolve; entered.resolve(); });
      }
      return { accepted: [mail.to] };
    },
  }));

  const sources = ["standalone", "merge", "history", "moved", "rollback"];
  const targets = ["holder", "other", "former", "peer"];
  const sessionFor = (name: string) => "fixture-session-" + name;
  const request = (name: string, email: string, expected = name) =>
    requestBinding(post("/api/auth/email-binding/request", { email, locale: "en-GB" }, sessionFor(name), expected));
  function tokenFor(email: string) {
    const token = inbox.get(email);
    assert.ok(token);
    return token;
  }
  const redeem = (token: string, session?: string, confirmed = true) =>
    confirm(post("/api/auth/email-binding/confirm", { token, confirmed, locale: "en-GB" }, session));
  const rowsFor = async (name: string) => (await control.query<{ id: string; payload: { tokenHash: string; deliveryPending: boolean; usedAt: string | null } }>(
    "SELECT id, payload FROM orm_rows WHERE table_name='emailBindingTokens' AND payload->>'userId'=$1", [name])).rows;
  const age = (name: string) => control.query("UPDATE orm_rows SET payload=jsonb_set(payload,'{createdAt}',to_jsonb($2::text)) WHERE table_name='emailBindingTokens' AND payload->>'userId'=$1", [name, createdAt]);
  const peerVersions = async () => (await control.query("SELECT 'u' AS source,xmin::text AS version FROM auth_users WHERE id='peer' UNION ALL SELECT 's',xmin::text FROM auth_sessions WHERE user_id='peer' ORDER BY source")).rows;
  try {
    await ensureSchema();
    await editProductData(data => {
      for (const name of [...sources, ...targets]) {
        const unbound = sources.includes(name);
        data.users.push({ id: name, email: unbound ? null : name + "@example.test",
          emailVerifiedAt: unbound ? null : createdAt, passwordHash: null,
          nickname: name, locale: "en-GB", role: "student", status: "active", createdAt });
        data.sessions.push({ id: "session-" + name, userId: name, tokenHash: hashToken(sessionFor(name)), createdAt, expiresAt });
        if (unbound) data.accounts.push({ id: "wechat-" + name, userId: name, provider: "wechat", providerSubject: "local:" + name, createdAt });
      }
      data.notifications.push({ id: "welcome", userId: "merge", title: "Welcome to Learning Guide", body: "fixture", createdAt, readAt: null });
      data.authoringActivities = [{ id: "historical", actorId: "history", action: "fixture", createdAt }];
    });
    assert.equal((await control.query("SELECT auth_ready AND auth_reset_ready AND notice_rows AS ready FROM product_row_state")).rows[0].ready, true);
    const peers = await peerVersions();
    await control.query("CREATE FUNCTION forbid_snapshot_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture forbids product snapshot rewrite'; END $$");
    await control.query("CREATE TRIGGER forbid_snapshot_write BEFORE INSERT OR UPDATE OR DELETE ON app_files FOR EACH ROW EXECUTE FUNCTION forbid_snapshot_write()");

    await t.test("failed mail remains hidden, concurrent reserve stays in cooldown and a superseded receipt cannot reappear", async () => {
      const wrongOwner = await request("standalone", "failed@example.test", "peer");
      assert.equal(wrongOwner.status, 403);
      assert.equal((await rowsFor("standalone")).length, 0);

      const failed = await request("standalone", "failed@example.test");
      assert.equal(failed.status, 503);
      const [failedRow] = await rowsFor("standalone");
      assert.equal(failedRow.payload.deliveryPending, true);
      assert.equal(await getPendingEmailBinding("standalone"), null);
      await age("standalone");

      const delayed = request("standalone", "slow@example.test");
      await Promise.race([entered.promise, delayed.then(async reply => {
        assert.fail("SMTP stand-in was not entered: " + reply.status + " " + await reply.text());
      })]);
      try {
        assert.equal((await request("standalone", "blocked@example.test")).status, 429);
        assert.equal(await getPendingEmailBinding("standalone"), null);
        await age("standalone");
        assert.equal((await request("standalone", "new@example.test")).status, 200);
      } finally {
        finishDelivery?.();
      }
      assert.equal((await delayed).status, 503);
      const [current] = await rowsFor("standalone");
      assert.equal(current.id, failedRow.id);
      assert.equal(current.payload.tokenHash, hashToken(tokenFor("new@example.test")));
      assert.equal(current.payload.deliveryPending, false);
      assert.equal((await getPendingEmailBinding("standalone"))?.email, "new@example.test");
      assert.equal((await redeem(tokenFor("slow@example.test"))).status, 400);
    });

    await t.test("confirmation is explicit and the same digest can only bind once", async () => {
      const raw = tokenFor("new@example.test");
      const declined = await redeem(raw, sessionFor("standalone"), false);
      assert.equal((await declined.json()).code, "confirmation_required");
      const replies = await Promise.all([redeem(raw, sessionFor("standalone")), redeem(raw, sessionFor("standalone"))]);
      assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
      const values = await Promise.all(replies.map(reply => reply.json()));
      assert.deepEqual(values.map(reply => reply.alreadyBound).sort(), [false, true]);
      assert.ok(values.every(reply => reply.sameUser && !reply.merged));
      assert.ok(replies.every(reply => reply.headers.get("set-cookie") === null));
      assert.equal(await getPendingEmailBinding("standalone"), null);
      const { rows: [user] } = await control.query("SELECT email FROM auth_users WHERE id='standalone'");
      assert.equal(user.email, "new@example.test");
    });

    await t.test("a moved target and a historical source are both rejected without writes", async () => {
      assert.equal((await request("moved", "former@example.test")).status, 200);
      await control.query("UPDATE auth_users SET email='changed@example.test' WHERE id='former'");
      const [before] = await rowsFor("moved");
      assert.equal((await (await redeem(tokenFor("former@example.test"))).json()).code, "email_in_use");
      assert.deepEqual((await rowsFor("moved"))[0], before);

      assert.equal((await request("history", "other@example.test")).status, 200);
      const [historical] = await rowsFor("history");
      assert.equal((await (await redeem(tokenFor("other@example.test"))).json()).code, "source_has_history");
      assert.deepEqual((await rowsFor("history"))[0], historical);
    });

    await t.test("failed consumption rolls back account transfer, proof and session changes", async () => {
      assert.equal((await request("rollback", "peer@example.test")).status, 200);
      await control.query(`
        CREATE FUNCTION block_consume() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture token write refused'; END $$;
        CREATE TRIGGER block_consume BEFORE UPDATE ON orm_rows FOR EACH ROW
          WHEN (NEW.table_name='emailBindingTokens' AND NEW.payload->>'userId'='rollback' AND NEW.payload->>'usedAt' IS NOT NULL)
          EXECUTE FUNCTION block_consume()`);
      const raw = tokenFor("peer@example.test");
      const [before] = await rowsFor("rollback");
      assert.equal((await redeem(raw, sessionFor("rollback"))).status, 400);
      assert.deepEqual((await rowsFor("rollback"))[0], before);
      assert.equal((await control.query("SELECT payload->>'userId' AS owner FROM orm_rows WHERE table_name='accounts' AND id='wechat-rollback'")).rows[0].owner, "rollback");
      assert.equal((await control.query("SELECT status FROM auth_users WHERE id='rollback'")).rows[0].status, "active");
      assert.equal((await control.query("SELECT count(*)::int AS n FROM auth_sessions WHERE user_id IN ('rollback','peer')")).rows[0].n, 2);
    });

    await t.test("merge moves WeChat once, revokes its source session and keeps the target session", async () => {
      assert.equal((await request("merge", "holder@example.test")).status, 200);
      const raw = tokenFor("holder@example.test");
      const signed = sessionFor("merge");
      const replies = await Promise.all([redeem(raw, signed), redeem(raw, signed)]);
      assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
      const rotated = replies.map(reply => reply.headers.get("set-cookie")).filter(v => v !== null);
      assert.equal(rotated.length, 1);
      const mergedSession = rotated[0].split(";")[0].split("=")[1];
      assert.equal((await currentProductUserFromRequest(post("/readback", {}, mergedSession)))?.id, "holder");
      assert.equal(await currentProductUserFromRequest(post("/readback", {}, signed), true), null);
      assert.equal((await currentProductUserFromRequest(post("/readback", {}, sessionFor("holder"))))?.id, "holder");
      const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
      assert.equal(snapshot.accounts.find(account => account.id === "wechat-merge")?.userId, "holder");
      assert.equal(snapshot.users.find(user => user.id === "merge")?.mergedIntoUserId, "holder");
      assert.equal(snapshot.notifications.some(notice => notice.id === "welcome"), false);
      assert.equal(snapshot.sessions.filter(session => session.userId === "holder").length, 2);
      assert.deepEqual(await peerVersions(), peers);
    });
  } finally {
    finishDelivery?.();
    await getPool().end();
    await control.end();
    process.env = original;
  }
});
