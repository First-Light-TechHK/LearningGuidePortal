import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { createSession, deleteSession, getUserBySessionToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { authenticateUser, prepareVerificationEmail, registerUser, verifyEmailToken } from "@/services/productStore";

test("verification and device replacement leave unrelated account history in PostgreSQL", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const previous = { ...process.env };
  const schema = "account_cost_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  const sockets = new Set<Socket>();
  const events = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const bytes = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  events.subscribe(track);
  try {
    await ensureSchema();
    const email = "history@example.test", password = randomUUID();
    const { id } = await registerUser({ email, password, nickname: "Learner" });
    const other = await registerUser({ email: "other@example.test", password, nickname: "Other" });
    const stale = "2001-01-01T00:00:00.000Z", later = "2099-01-01T00:00:00.000Z";
    const body = "x".repeat(65536);
    const pc = { type: "pc" as const, browser: null, system: null, countryCode: "GB" };
    const desktop = randomUUID(), phone = randomUUID();
    await editProductData(data => {
      for (let i = 0; i < 512; i++) data.verificationTokens.push({
        id: "history" + i, tokenHash: hashToken(randomUUID()), userId: id, createdAt: stale, expiresAt: stale, usedAt: stale
      });
      for (let i = 0; i < 6; i++) data.verificationTokens.push({
        id: "open" + i, tokenHash: hashToken(randomUUID()), userId: id, createdAt: stale, expiresAt: stale, usedAt: null
      });
      data.verificationTokens.push({ id: "peer", tokenHash: hashToken(randomUUID()), userId: other.id,
        createdAt: stale, expiresAt: later, usedAt: null });
      data.notifications.push({ id: "history", userId: id, title: "Other topic", body, readAt: null, createdAt: stale },
        { id: "welcome", userId: other.id, title: "Welcome to Learning Guide", body, readAt: null, createdAt: stale });
      data.sessions.push(
        { id: "desktop", userId: id, tokenHash: hashToken(desktop), createdAt: stale, expiresAt: later, device: pc,
          browserDevice: { type: "mobile", browser: body, system: null } },
        { id: "phone", userId: id, tokenHash: hashToken(phone), createdAt: stale, expiresAt: later,
          device: { ...pc, type: "mobile" }, browserDevice: { type: "pc", system: body, browser: null } });
    });
    const history = async () => (await query(`SELECT 'verificationTokens' AS table_name, id, xmin::text FROM auth_verification
      WHERE id LIKE 'history%' OR id='peer'
      UNION ALL SELECT table_name, id, xmin::text FROM orm_rows
      WHERE table_name='notifications' AND id IN ('history','welcome')
      ORDER BY table_name,id`)).rows;
    const original = await history();
    assert.equal(original.length, 515);
    const before = bytes();
    const send = await prepareVerificationEmail(id, email);
    const reserved = bytes();
    let link = "";
    await send(async token => { link = token; });
    const delivered = bytes();
    const activated = await verifyEmailToken(link);
    const verified = bytes();
    assert.equal(activated.id, id);
    assert.equal(activated.status, "active");
    await assert.rejects(verifyEmailToken(link), /invalid/);
    const user = await authenticateUser(email, password);
    const start = bytes();
    const session = await createSession(id, { passwordIdentity: user, device: pc, replaceExisting: "preserve-other-device-type" });
    const replaced = bytes();
    const received = { reserve: reserved - before, confirm: delivered - reserved,
      activate: verified - delivered, replace: replaced - start };
    t.diagnostic("PostgreSQL received bytes " + JSON.stringify(received));
    assert.equal(await getUserBySessionToken(desktop), null);
    assert.equal((await getUserBySessionToken(phone))?.id, id);
    assert.equal((await getUserBySessionToken(session.token))?.id, id);
    await deleteSession(session.token);
    assert.equal(await getUserBySessionToken(session.token), null);
    assert.equal((await getUserBySessionToken(phone))?.id, id);
    const result = await readProductData();
    assert.equal(result.verificationTokens.filter(row => row.userId === id && !row.usedAt).length, 0);
    assert.equal(result.verificationTokens.filter(row => row.userId === other.id && !row.usedAt).length, 1);
    assert.equal(result.notifications.filter(row => row.userId === id && row.title === "Welcome to Learning Guide").length, 1);
    assert.deepEqual(await history(), original);
    for (const [step, amount] of Object.entries(received)) assert.ok(amount > 0 && amount < body.length, step);
  } finally {
    events.unsubscribe(track);
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = previous;
  }
});
