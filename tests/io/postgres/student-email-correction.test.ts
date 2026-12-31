import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { readStudentAccessAudit } from "@/repositories/studentAccessRows";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { openPrivateDatabase } from "./privateDatabase";
import type { ProductUser, StudentAdminEvent } from "@/contracts/product";
import { POST as correctThroughIntegration } from "@/app/api/integration/students/[id]/actions/route";
import { editProductData, readPersistedProductSnapshot } from "@/repositories/productRepository";
import { updateUserProfile } from "@/services/productStore";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

const actor = { id: "local-operator", name: "Local operator", role: "OPERATION_ADMIN" };
const createdAt = "2025-01-01T00:00:00.000Z";
const expiresAt = "2099-01-01T00:00:00.000Z";
const fixtureToken = "local-student-manager";
const appPath = "learning_guide/product.json";
const email = (id: string) => id + "@example.test";

function correct(id: string, address: string, exempt = true, token = fixtureToken) {
  const request = new Request("https://local.example.test/api/integration/students/" + id + "/actions", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "change_email", actor, email: address, reason: "Local correction",
      exemption: exempt ? { reference: "Verified manually" } : null,
    }),
  });
  return correctThroughIntegration(request, { params: Promise.resolve({ id }) });
}

test("employee email correction and learner profile share the user lock", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "student_sync_" + randomUUID().replaceAll("-", "");
  const observer = await openPrivateDatabase(url);
  await observer.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_STUDENTS_TOKEN: fixtureToken,
  });
  t.after(async () => {
    try { await getPool().end(); } finally { await observer.end(); }
  });
  await ensureSchema();
  const legacyEvent: StudentAdminEvent = {
    id: "previous-audit", userId: "learner", action: "account.activated",
    actor, before: null, after: null, reason: null, reference: null, createdAt,
  };
  await editProductData(data => {
    for (const id of ["learner", "peer", "pending", "another-pending", "rollback", "claim-a", "claim-b", "fallback"]) {
      const pending = id.includes("pending");
      const user: ProductUser = {
        id, nickname: id, role: "student", locale: "en-GB", status: pending ? "pending" : "active",
        email: email(id), passwordHash: "fixture-hash-" + id, emailVerifiedAt: pending ? null : createdAt, createdAt,
      };
      data.users.push(user);
      data.sessions.push({ id: id + "-session", userId: id, tokenHash: id + "-session-hash", createdAt, expiresAt });
      data.verificationTokens.push({ id: id + "-proof", userId: id, tokenHash: id + "-old-proof-hash", createdAt, expiresAt, usedAt: null });
      data.passwordResetTokens.push({ id: id + "-reset", userId: id, tokenHash: id + "-old-reset-hash", createdAt, expiresAt, usedAt: null });
    }
    data.studentAdminEvents = [legacyEvent];
  });
  const flags = async () => (await observer.query("SELECT auth_ready, auth_reset_ready FROM product_row_state")).rows[0];
  assert.deepEqual(await flags(), { auth_ready: true, auth_reset_ready: true });

  const current = async (id: string) => (await observer.query(`SELECT
    auth_user_value(u) AS account, u.xmin::text AS version,
    ARRAY(SELECT to_jsonb(s) FROM auth_sessions s WHERE user_id=u.id ORDER BY id) AS sessions,
    ARRAY(SELECT to_jsonb(v) FROM auth_verification v WHERE user_id=u.id ORDER BY id) AS proofs,
    ARRAY(SELECT to_jsonb(r) FROM auth_password_resets r WHERE user_id=u.id ORDER BY id) AS resets
    FROM auth_users u WHERE id=$1`, [id])).rows[0];
  const base = async () => (await observer.query("SELECT content, xmin::text AS version FROM app_files WHERE path=$1", [appPath])).rows[0];
  const audits = () => readStudentAccessAudit((sql, args) => observer.query(sql, args));

  const firstBase = await base();
  const peerInitial = await current("peer");
  const source = await current("learner");
  await observer.query(`CREATE FUNCTION no_student_snapshot() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'student correction attempted a full snapshot'; END $$;
    CREATE TRIGGER no_student_snapshot BEFORE INSERT OR UPDATE ON app_files
      FOR EACH ROW WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION no_student_snapshot()`);

  const denied = await correct("learner", email("new"), true, "wrong-token");
  assert.equal(denied.status, 401);
  const occupied = await correct("learner", email("peer"));
  assert.equal(occupied.status, 409);
  const identical = await correct("learner", email("learner"));
  assert.equal(identical.status, 400);
  assert.deepEqual(await current("learner"), source);
  assert.equal((await audits()).filter(event => event.action.startsWith("email.changed")).length, 0);

  async function waitForUserWriters(blocker: number, count: number) {
    // Observe the actual lock queue rather than relying on request delay.
    const deadline = performance.now() + 5_000;
    let queued = 0;
    do {
      const { rows: [{ waiting }] } = await observer.query<{ waiting: number }>(`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE locktype='advisory' AND classid=719306 AND NOT granted
          AND ($1=ANY(pg_blocking_pids(pid)) OR EXISTS (
            SELECT FROM unnest(pg_blocking_pids(pid)) AS blocker(id)
            WHERE $1=ANY(pg_blocking_pids(blocker.id))))`, [blocker]);
      queued = waiting;
      if (waiting >= count) return;
      await delay(20);
    } while (performance.now() < deadline);
    assert.fail(`Expected ${count} waiters at the user lock, observed ${queued}`);
  }

  async function contend(correctionFirst: boolean, address: string, nickname: string, locale: "en-GB" | "zh-CN") {
    const blocker = new Client({ connectionString: scoped.toString(), ssl: postgresSsl(scoped.toString()) });
    await blocker.connect();
    const { rows: [{ pid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await blocker.query("BEGIN; SELECT pg_advisory_xact_lock_shared(719301,1); SELECT pg_advisory_xact_lock(719306,hashtext('learner'))");
    const responses: Promise<unknown>[] = [];
    let action: Promise<Response> | undefined;
    const beginCorrection = () => {
      action = correct("learner", address);
      responses.push(action);
    };
    const beginProfile = () => {
      responses.push(updateUserProfile({ userId: "learner", nickname, locale }));
    };
    try {
      // Against the baseline the aggregate writer waits on the global barrier.
      // Probe the write separately below before asserting the key-specific queue.
      if (correctionFirst) beginCorrection();
      else beginProfile();
      responses[0].catch(() => {});
      await waitForUserWriters(pid, 1);
      if (correctionFirst) beginProfile();
      else beginCorrection();
      responses[1].catch(() => {});
      await waitForUserWriters(pid, 2);
      await blocker.query("COMMIT");
    } finally {
      await blocker.end();
      await Promise.allSettled(responses);
    }
    await Promise.all(responses);
    assert.ok(action);
    const response = await action;
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.student.email, address);
    const saved = await current("learner");
    assert.equal(saved.account.email, address);
    assert.equal(saved.account.nickname, nickname);
    assert.equal(saved.account.locale, locale);
  }

  const first = await correct("learner", email("first-address"));
  const firstBody = await first.json();
  assert.equal(first.status, 200, JSON.stringify(firstBody));
  assert.equal(firstBody.student.emailVerification, "admin_exempt");
  assert.deepEqual(firstBody.email, { sent: false });
  const saved = await current("learner");
  assert.equal(saved.account.passwordHash, source.account.passwordHash);
  assert.deepEqual(saved.sessions, []);
  assert.ok(saved.proofs.every((proof: { used_at: string | null }) => proof.used_at));
  assert.ok(saved.resets.every((proof: { used_at: string | null }) => proof.used_at));
  assert.deepEqual(await current("peer"), peerInitial);
  assert.deepEqual(await base(), firstBase);
  console.log("ok keyed correction, proof invalidation, session retirement and unrelated physical row");

  await contend(false, email("after-profile"), "After profile", "zh-CN");
  await contend(true, email("after-correction"), "After correction", "en-GB");
  assert.deepEqual(await base(), firstBase);
  console.log("ok observed both user-lock orderings and retained both sets of fields");

  const pending = await correct("pending", email("new-pending"), false);
  assert.equal(pending.status, 200);
  assert.equal((await current("pending")).account.status, "pending");
  assert.equal((await current("pending")).account.passwordHash, null);
  const exempt = await correct("another-pending", email("new-exempt"));
  assert.equal(exempt.status, 200);
  assert.equal((await current("another-pending")).account.status, "active");
  assert.equal((await current("another-pending")).account.passwordHash, null);
  console.log("ok pending and staff-attested branches preserve credential ownership rules");

  await observer.query(`CREATE FUNCTION reject_student_audit() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'synthetic audit storage failure'; END $$;
    CREATE TRIGGER reject_student_audit BEFORE INSERT ON student_access_audit
    FOR EACH ROW WHEN (NEW.user_id='rollback')
    EXECUTE FUNCTION reject_student_audit()`);
  const beforeFailure = await current("rollback");
  const beforeAudits = await audits();
  const failed = await correct("rollback", email("rejected-by-storage"));
  assert.equal(failed.status, 500);
  assert.deepEqual(await current("rollback"), beforeFailure);
  assert.deepEqual(await audits(), beforeAudits);
  console.log("ok audit insertion failure rolled back identity, proofs and sessions");

  const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
  assert.equal(snapshot.users.find(user => user.id === "learner")?.email, email("after-correction"));
  const merged = snapshot.studentAdminEvents ?? [];
  assert.deepEqual(merged.find(event => event.id === legacyEvent.id), legacyEvent);
  assert.equal(merged.filter(event => event.action.startsWith("email.changed")).length, 5);
  assert.equal(new Set(merged.map(event => event.id)).size, merged.length);
  const learnerAudit = merged.filter(event => event.userId === "learner" && event.action.startsWith("email.changed"));
  assert.deepEqual(learnerAudit.map(event => event.after), [
    { email: email("first-address"), verification: "admin_exempt" },
    { email: email("after-profile"), verification: "admin_exempt" },
    { email: email("after-correction"), verification: "admin_exempt" },
  ]);
  assert.deepEqual(await base(), firstBase);
  assert.deepEqual(await flags(), { auth_ready: true, auth_reset_ready: true });
  console.log("ok independent stored snapshot sees legacy audit and all keyed events exactly once");

  const chosen = email("same-target");
  const contenders = [await current("claim-a"), await current("claim-b")];
  const claims = await Promise.all([correct("claim-a", chosen), correct("claim-b", chosen)]);
  assert.deepEqual(claims.map(response => response.status).sort(), [200, 409]);
  const winner = claims.findIndex(response => response.status === 200);
  const loser = 1 - winner;
  assert.equal((await claims[loser].json()).code, "email_taken");
  const ids = ["claim-a", "claim-b"];
  assert.equal((await current(ids[winner])).account.email, chosen);
  assert.deepEqual(await current(ids[loser]), contenders[loser]);
  assert.deepEqual(await base(), firstBase);
  console.log("ok concurrent claims for one address produce one winner and an unchanged loser");

  await observer.query("DROP TRIGGER no_student_snapshot ON app_files");
  await observer.query("UPDATE product_row_state SET auth_reset_ready=false");
  const fallback = await correct("fallback", email("fallback-address"));
  assert.equal(fallback.status, 200);
  assert.equal((await current("fallback")).account.email, email("fallback-address"));
  assert.notEqual((await base()).version, firstBase.version);
  assert.equal((await observer.query("SELECT 1 FROM student_access_state")).rowCount, 1);
  const checkpoint = await readPersistedProductSnapshot({ databaseOnly: true });
  const history = checkpoint.studentAdminEvents ?? [];
  assert.equal(history.filter(event => event.action.startsWith("email.changed")).length, 7);
  assert.equal(new Set(history.map(event => event.id)).size, history.length);
  assert.deepEqual(history.find(event => event.id === legacyEvent.id), legacyEvent);
  assert.deepEqual(await flags(), { auth_ready: true, auth_reset_ready: true });
  console.log("ok incomplete reset coverage delegates to compatibility write and keeps audit history");

  // An older writer appended a distinct event and a stale duplicate. A
  // checkpoint must retain the former and prefer the 064 copy of the latter.
  const delayed = { ...legacyEvent, id: "historical-append" };
  await observer.query("INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES " +
    "('studentAdminEvents',$1,$2,1),('studentAdminEvents',$3,$4,2)", [
    delayed.id, delayed, legacyEvent.id, { ...legacyEvent, action: "outdated" },
  ]);
  const expected = [...history, delayed];
  assert.deepEqual((await readPersistedProductSnapshot()).studentAdminEvents, expected);
  for (let i = 0; i < 2; i++) {
    await editProductData(data => { data.users.find(user => user.id === "peer")!.nickname = "Checkpoint " + i; });
    assert.deepEqual((await readPersistedProductSnapshot()).studentAdminEvents, expected);
    assert.deepEqual(await audits(), expected);
    assert.equal((await observer.query("SELECT FROM orm_rows WHERE table_name='studentAdminEvents'")).rowCount, 0);
    assert.equal("studentAdminEvents" in JSON.parse((await base()).content), false);
    assert.equal("featureAccess" in JSON.parse((await base()).content), false);
  }
  const target = schema + "_restored";
  const destination = new URL(url);
  destination.searchParams.set("options", "-c search_path=" + target);
  const file = join(await mkdtemp(join(tmpdir(), "student-history-")), "product.json");
  const cli = (db: URL, ...args: string[]) => promisify(execFile)(process.execPath,
    ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
    { env: { ...process.env, DATABASE_URL: db.toString() } });
  const { sha256 } = JSON.parse((await cli(scoped, "export", file)).stdout);
  await observer.query("CREATE SCHEMA " + target + "; SET search_path TO " + target);
  await observer.query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
  await cli(destination, "restore", file, sha256, "--empty-only");
  await cli(destination, "verify", file, sha256);
  assert.deepEqual(await audits(), expected);
  assert.equal((await observer.query("SELECT 1 FROM student_access_state")).rowCount, 1);
  console.log("ok 064 authority, historical import, both checkpoints and independent restore readback");
});
