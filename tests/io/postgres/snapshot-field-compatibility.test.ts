import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { readLegacyReminderMove } from "@/repositories/notificationEmailRows";
import { readSettingsSessionRows } from "@/repositories/productRepository";
import { readStudentListRows } from "@/repositories/studentListRows";
import { requiredMigrations } from "@/repositories/rowCoverage";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { confirmEmailBinding, issueEmailBinding } from "@/services/productStore";

test("legacy fields resolve under current row ownership without casting unrelated history", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const original = { ...process.env };
  const schema = "doc_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path TO " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  try {
    await ensureSchema();
    const createdAt = "2021-01-01T00:00:00.000Z", expiresAt = "2099-01-01T00:00:00.000Z";
    const users = ["reader", "peer", "source"].map(id => ({
      id, createdAt, nickname: id, role: "student", status: "active", locale: "en-GB", passwordHash: null,
      email: id === "source" ? null : id + "@example.test", emailVerifiedAt: id === "source" ? null : createdAt,
    }));
    const sessions = ["reader", "peer"].map(userId => ({
      id: userId + "-session", userId, tokenHash: hashToken("session-" + userId), createdAt, expiresAt,
      device: { type: "pc", system: "Mac", browser: "Chrome" },
    }));
    const account = { id: "provider", userId: "source", provider: "wechat", providerSubject: "original", createdAt };
    const access = { userId: "reader", feature: "improve_tutor", value: "deny" };
    const move = { id: "historical", startsAt: expiresAt };
    // Legal JSON outside the JSONB numeric range. The four consumers need
    // only their own fields. Use the same source for ownership and fallback.
    const body = JSON.stringify({
      version: 1, users, accounts: [account], plans: [], courses: [], featureAccess: { overrides: [access] },
      sessions: sessions.map(s => ({ ...s, device: { ...s.device, countryCode: s.userId === "reader" ? "HK" : "JP" } })),
      studyGroupMoves: { meeting: move }, entitlements: [{ id: "old", userId: "source" }],
      studyRecords: [{ id: "other", userId: "peer" }],
    }).replace("{", '{"unrelated":1e200000,');
    const doc = "learning_guide/product.json";
    await control.query("INSERT INTO app_files(path,storage,content) VALUES($1,'db',$2)", [doc, body]);
    const add = async (name: string, value: { id: string; userId?: string }) => control.query(
      "INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES($1,$2,$3,1)", [name, value.id, value]);
    for (const user of users) await add("users", user);
    for (const session of sessions) await add("sessions", session);
    await add("accounts", account);
    await control.query("INSERT INTO data_migrations(id) SELECT unnest($1::text[])", [requiredMigrations]);
    await control.query(`INSERT INTO product_row_state(singleton,ordered_rows,registration_rows,reset_rows,notice_rows)
      VALUES(true,true,true,true,true)`);
    assert.equal((await control.query("SELECT auth_checkpoint_provider_identities() AS ok")).rows[0].ok, true);

    await t.test("a device can inherit only its own historical region and never survive revocation", async () => {
      const settings = () => readSettingsSessionRows(sessions[0].tokenHash);
      assert.deepEqual((await settings())?.sessions, [{ ...sessions[0], device: { ...sessions[0].device, countryCode: "HK" } }]);
      await control.query("DELETE FROM auth_sessions WHERE user_id='reader'");
      assert.deepEqual(await settings(), { users: [], sessions: [] });
    });

    await t.test("an empty move document overrides the matching historical reminder", async () => {
      assert.deepEqual(await readLegacyReminderMove("meeting"), { move });
      assert.deepEqual(await readLegacyReminderMove("absent"), { move: null });
      await control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:studyGroupMoves','studyGroupMoves','{}')");
      assert.equal(await readLegacyReminderMove("meeting"), undefined);
    });

    await t.test("student filters and details stop using legacy overrides at access cutover", async () => {
      const list = () => readStudentListRows({ special: "any", page: 1, pageSize: 20 }, Date.now());
      const before = await list();
      assert.deepEqual(before?.data?.users.map(u => u.id), ["reader"]);
      assert.deepEqual(before?.data?.overrides, [access]);
      await control.query("INSERT INTO student_access_state(version) VALUES(1)");
      assert.equal((await list())?.total, 0);
    });

    await t.test("a historical grant blocks an identity merge until a row replaces that grant", async () => {
      const { token } = await issueEmailBinding("source", "peer@example.test");
      const merge = () => confirmEmailBinding(token, { confirmed: true });
      const owner = async () => (await control.query("SELECT user_id FROM auth_provider_identities WHERE id='provider'")).rows;
      await assert.rejects(merge(), /source_has_history/);
      assert.deepEqual(await owner(), [{ user_id: "source" }]);
      await add("entitlements", { id: "old", userId: "peer" });
      const saved = await merge();
      assert.equal(saved.merged, true);
      assert.equal(saved.userId, "peer");
      assert.deepEqual(await owner(), [{ user_id: "peer" }]);
    });

    assert.equal((await control.query("SELECT content=$1 AS same FROM app_files WHERE path=$2", [body, doc])).rows[0].same, true);
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
