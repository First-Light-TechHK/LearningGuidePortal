import assert from "node:assert/strict";
import { randomUUID, scryptSync } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { POST } from "@/app/api/auth/login/route";
import type { ProductUser } from "@/contracts/product";
import { dataMigrations } from "@/db/data-migrations";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { authenticateUser, ensureProductData } from "@/services/productStore";
import { PASSWORD, jsonRequest } from "../harness";

test("login uses the effective account, recognises historical identities and never revives a removed sign-in", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const original = { ...process.env };
  const schema = "auth_read_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });

  // Observe transport bytes only. No statement text, parameters or payloads.
  const sockets = new Set<Socket>();
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const bytes = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  const connections = channel("net.client.socket");
  connections.subscribe(track);
  try {
    await ensureSchema();
    const email = "student@example.test";
    const salt = randomUUID();
    const active: ProductUser = {
      id: "student", nickname: "Original", email, locale: "en-GB", role: "student",
      passwordHash: ["scrypt", salt, scryptSync(PASSWORD, salt, 64).toString("hex")].join("$"),
      status: "active", emailVerifiedAt: new Date().toISOString(), createdAt: new Date().toISOString()
    };
    const fixture = { ...defaultData(), users: [active], conversations: [{ id: "other", content: "x".repeat(1024 * 1024) }] };
    const snapshot = (users: ProductUser[]) => query(
      "INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db',$1) " +
      "ON CONFLICT (path) DO UPDATE SET content=EXCLUDED.content", [JSON.stringify({ ...fixture, users })]);
    const overlay = (user: ProductUser) => query(
      "INSERT INTO orm_rows(table_name,id,payload) VALUES ('users',$1,$2) " +
      "ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload", [user.id, JSON.stringify(user)]);
    const login = (address: string) =>
      POST(jsonRequest("POST", "http://localhost/api/auth/login", { email: address, password: PASSWORD }));

    await snapshot([active]);
    await query("INSERT INTO data_migrations(id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [dataMigrations.map(m => m.id)]);
    assert.deepEqual((await authenticateUser(email, PASSWORD)).areasOfInterest, []);

    const moved = { ...active, nickname: "Changed", email: "new@example.test" };
    await overlay(moved);
    const start = bytes();
    const expected = (await ensureProductData()).users.find(item => item.email === moved.email);
    const full = bytes() - start;
    const before = bytes();
    const result = await authenticateUser("  NEW@example.test ", PASSWORD);
    const selected = bytes() - before;
    assert.deepEqual(result, expected);
    assert.equal(result.nickname, "Changed");
    if (sockets.size) t.diagnostic(`PG received bytes, aggregate ${full}, password lookup ${selected}`);
    assert.equal((await login(email)).status, 401);
    await overlay({ ...moved, passwordHash: null });
    assert.equal((await login(moved.email)).status, 401);
    await overlay({ ...moved, deactivatedAt: new Date().toISOString() });
    assert.equal((await login(moved.email)).status, 401);
    assert.equal((await ensureProductData()).sessions.length, 0);

    // The earlier base-only user must win over an added row with the same email.
    await overlay(moved);
    const historical = { ...active, id: "first", email: moved.email };
    await snapshot([historical, active]);
    assert.equal((await authenticateUser(moved.email, PASSWORD)).id, historical.id);
    await snapshot([{ ...historical, passwordHash: null }, active]);
    await assert.rejects(authenticateUser(moved.email, PASSWORD), /incorrect/);

    // Only the first repeated base ID is replaced in a legacy document.
    await snapshot([{ ...active, email: null }, active]);
    assert.equal((await authenticateUser(email, PASSWORD)).nickname, "Original");
    await snapshot([]);
    assert.equal((await authenticateUser(moved.email, PASSWORD)).nickname, "Changed");
    await query("DELETE FROM orm_rows WHERE table_name='users' AND id=$1", [active.id]);
    assert.equal((await login(moved.email)).status, 401);

    await snapshot([active]);
    await overlay(moved);
    const response = await login(moved.email);
    assert.equal(response.status, 200);
    assert.ok(response.headers.has("set-cookie"));
    assert.equal((await response.json()).data.user.nickname, "Changed");
    assert.deepEqual((await ensureProductData()).sessions.map(s => s.userId), [active.id]);
  } finally {
    connections.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
