import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { editProductData, readPersistedProductSnapshot } from "@/repositories/productRepository";
import { createSession, deleteSession, getPersistedSessionUser } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import {
  authenticateUser, issueEmailVerificationToken, prepareVerificationEmail, registerUser, requestPasswordReset,
  resetPassword, updateUserProfile, verifyEmailToken,
} from "@/services/productStore";

test("legacy identity documents and committed row writes agree after a new read", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const original = { ...process.env };
  const schema = "legacy_identity_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path=" + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=3000");
  Object.assign(process.env, { APP_ENV: "DEV", EMAIL_VERIFICATION_REQUIRED: "1", DATABASE_URL: scoped.toString(),
    STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });

  const snapshot = () => readPersistedProductSnapshot({ databaseOnly: true });
  const legacyCollections = ["users", "sessions", "verificationTokens", "passwordResetTokens"] as const;
  type Collection = (typeof legacyCollections)[number];
  function override(table: Collection, payload: unknown, id: string = table) {
    return control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES($1,$2,$3::jsonb)",
      ["doc:" + table, id, JSON.stringify(payload)]);
  }
  async function document(table: Collection) {
    return (await control.query("SELECT payload FROM orm_rows WHERE table_name=$1 AND id=$2", ["doc:" + table, table])).rows[0].payload;
  }
  async function independentRows() {
    return (await control.query(`
      SELECT table_name,id,payload,xmin::text AS revision FROM orm_rows
      WHERE table_name IN ('users','sessions','verificationTokens','passwordResetTokens')
        OR table_name LIKE 'doc:%' ORDER BY 1,2`)).rows;
  }
  async function account(nickname: string) {
    return registerUser({ email: nickname.toLowerCase() + "@example.test", nickname, password: randomUUID() });
  }
  try {
    await ensureSchema();
    const owner = await account("Before");
    await verifyEmailToken(await issueEmailVerificationToken(owner.id));
    const peer = await account("Peer");
    await verifyEmailToken(await issueEmailVerificationToken(peer.id));
    const pending = await account("Pending");
    const session = await createSession(owner.id);
    const peerSession = await createSession(peer.id);

    await t.test("certified identity writes still work while the aggregate table is inaccessible", async () => {
      await control.query("BEGIN");
      try {
        await control.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
        const temporary = await createSession(peer.id);
        await deleteSession(temporary.token);
        assert.equal(await getPersistedSessionUser(temporary.token), null);
        assert.equal((await updateUserProfile({ userId: peer.id, nickname: "Peer Latest" })).nickname, "Peer Latest");
      } finally {
        await control.query("ROLLBACK");
      }
      assert.equal((await getPersistedSessionUser(peerSession.token))?.nickname, "Peer Latest");
    });

    await t.test("a legacy logout cannot promote or reorder tied verification attempts", async () => {
      const history = await account("Historical");
      await issueEmailVerificationToken(history.id);
      await editProductData(() => undefined);
      const { rows: [first] } = await control.query(
        "SELECT study_position, payload FROM orm_rows WHERE table_name='verificationTokens' AND payload->>'userId'=$1",
        [history.id],
      );
      const tied = { ...first.payload, id: "legacy-tied-position", tokenHash: hashToken(randomUUID()) };
      await control.query("INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES('verificationTokens',$1,$2,$3)",
        [tied.id, tied, first.study_position]);
      const ordinals = async () => (await control.query(
        "SELECT id, study_position, xmin::text AS revision FROM orm_rows WHERE table_name='verificationTokens' AND payload->>'userId'=$1 ORDER BY id",
        [history.id],
      )).rows;
      const before = await ordinals();
      assert.equal(before.length, 2);
      assert.equal(before[0].study_position, before[1].study_position);
      await assert.rejects(deleteSession(session.token), /verification history has ambiguous positions/i);
      assert.deepEqual(await ordinals(), before);
      assert.equal((await getPersistedSessionUser(session.token))?.id, owner.id);
      assert.equal((await control.query("SELECT auth_ready FROM product_row_state")).rows[0].auth_ready, false);
      // Resolve this synthetic fixture before testing explicit document precedence.
      await control.query("UPDATE orm_rows SET study_position=study_position+1 WHERE table_name='verificationTokens' AND id=$1", [tied.id]);
    });

    // Historical documents are inserted exactly as after an explicit cutback.
    // The retained files and ordinary ORM rows can initially contain the same values.
    await editProductData(() => undefined);
    const initial = await snapshot();
    await control.query("SELECT auth_export_legacy()");
    for (const table of legacyCollections) await override(table, initial[table]);

    await t.test("logout is visible from a new context and a later aggregate save cannot restore it", async () => {
      await deleteSession(session.token);
      assert.equal(await getPersistedSessionUser(session.token), null);
      assert.equal((await getPersistedSessionUser(peerSession.token))?.id, peer.id);
      const live = (await snapshot()).sessions;
      assert.equal(live.length, 1);
      assert.equal(live[0].userId, peer.id);
      assert.deepEqual(await document("sessions"), live);
      assert.equal((await control.query("SELECT count(*)::int AS n FROM orm_rows WHERE table_name='sessions'")).rows[0].n, 1);
      await updateUserProfile({ userId: owner.id, nickname: "After" });
      assert.equal(await getPersistedSessionUser(session.token), null);
      assert.equal((await control.query("SELECT count(*)::int AS n FROM orm_rows WHERE table_name='sessions'")).rows[0].n, 1);
    });

    await t.test("profile readback follows the authoritative user document and retains other data", async () => {
      const current = await snapshot();
      assert.equal(current.users.find(user => user.id === owner.id)?.nickname, "After");
      assert.deepEqual(current.users.find(user => user.id === peer.id), initial.users.find(user => user.id === peer.id));
      assert.deepEqual(await document("users"), current.users);
      assert.equal((await control.query("SELECT payload->>'nickname' AS nickname FROM orm_rows WHERE table_name='users' AND id=$1", [owner.id])).rows[0].nickname, "After");
    });

    await t.test("verification records delivery, consumes once and leaves the user active after another read", async () => {
      const send = await prepareVerificationEmail(pending.id, pending.email!);
      const reserved = (await snapshot()).verificationTokens.find(token => token.userId === pending.id);
      assert.ok(reserved);
      assert.ok(reserved.tokenHash.startsWith("pending:"));
      let delivered = "";
      await send(async token => { delivered = token; });
      assert.ok(delivered);
      assert.ok((await snapshot()).verificationTokens.some(token => token.tokenHash === hashToken(delivered)));
      assert.equal((await verifyEmailToken(delivered)).id, pending.id);
      await assert.rejects(verifyEmailToken(delivered), /invalid or has expired/);
      const state = await snapshot();
      assert.equal(state.users.find(user => user.id === pending.id)?.status, "active");
      assert.ok(state.verificationTokens.find(token => token.id === reserved.id)?.usedAt);
      assert.deepEqual(await document("verificationTokens"), state.verificationTokens);
    });

    await t.test("password recovery stores the reserved proof, consumes once and revokes only the owner", async () => {
      const beforeReset = await createSession(owner.id);
      const { token } = await requestPasswordReset(owner.email!, true);
      assert.ok(token);
      const requested = await snapshot();
      assert.ok(requested.passwordResetTokens.some(item => item.tokenHash === hashToken(token) && !item.usedAt));
      assert.deepEqual(await document("passwordResetTokens"), requested.passwordResetTokens);
      const newPassword = randomUUID();
      await resetPassword(token, newPassword);
      await assert.rejects(resetPassword(token, newPassword), /invalid or has expired/);
      assert.equal((await authenticateUser(owner.email!, newPassword)).id, owner.id);
      assert.equal(await getPersistedSessionUser(beforeReset.token), null);
      assert.equal((await getPersistedSessionUser(peerSession.token))?.id, peer.id);
      assert.deepEqual(await document("passwordResetTokens"), (await snapshot()).passwordResetTokens);
    });

    await t.test("a document write error rolls back the ordinary rows and effective user together", async () => {
      await control.query(`
        CREATE FUNCTION reject_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture rejects identity document write'; END $$;
        CREATE TRIGGER reject_document_change BEFORE UPDATE ON orm_rows FOR EACH ROW
          WHEN (OLD.table_name='doc:users' AND OLD.payload IS DISTINCT FROM NEW.payload)
          EXECUTE FUNCTION reject_document_change()`);
      const before = await independentRows();
      try {
        await assert.rejects(updateUserProfile({ userId: owner.id, nickname: "Rejected" }), /fixture rejects/);
        assert.deepEqual(await independentRows(), before);
        assert.equal((await snapshot()).users.find(user => user.id === owner.id)?.nickname, "After");
      } finally {
        await control.query("DROP TRIGGER reject_document_change ON orm_rows");
      }
    });

    await t.test("ambiguous document authority rejects the write without changing either copy", async () => {
      await override("users", await document("users"), "duplicate");
      const before = await independentRows();
      await assert.rejects(updateUserProfile({ userId: owner.id, nickname: "Ambiguous" }),
        /historical identity document/i);
      assert.deepEqual(await independentRows(), before);
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
