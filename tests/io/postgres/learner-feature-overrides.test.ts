import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { GET as settings, PUT as saveSettings } from "@/app/api/integration/feature-access/route";
import { POST as emergency } from "@/app/api/integration/feature-access/emergency/route";
import { GET as listStudents } from "@/app/api/integration/students/route";
import { GET as student } from "@/app/api/integration/students/[id]/route";
import { PUT as saveOverride } from "@/app/api/integration/students/[id]/feature-overrides/route";
import { GET as available } from "@/app/api/me/features/route";
import type { FeatureSettingsResponse, MyFeaturesResponse, OverrideValue, StudentDetails, StudentListResponse } from "@/contracts/student-management";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { SESSION_COOKIE } from "@/services/productAuth";
import { createSession } from "@/services/productStore";
import { openPrivateDatabase } from "./privateDatabase";

const feature = "ai_support_assistant";
const actor = { id: "local-operator", name: "Local operator", role: "OPERATION_ADMIN" };
const reason = "Synthetic policy transition";
const url = (path: string) => "https://local.example.test/api/" + path;

async function read<T>(reply: Promise<Response>, expected = 200): Promise<T> {
  const response = await reply;
  assert.equal(response.status, expected);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return response.json();
}

test("emergency off overrides a learner exception without erasing it or changing another learner", async t => {
  const connection = process.env.DATABASE_URL;
  assert.ok(connection);
  const db = await openPrivateDatabase(connection);
  const schema = "learner_policy_" + randomUUID().replaceAll("-", "");
  const previous = { ...process.env };
  t.after(async () => {
    try { await getPool().end(); } finally { await db.end(); process.env = previous; }
  });
  await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const scoped = new URL(connection);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const token = randomUUID();
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    PORTAL_STUDENTS_TOKEN: token,
  });
  await ensureSchema();
  const createdAt = "2025-02-01T00:00:00.000Z";
  await editProductData(data => {
    for (const id of ["alpha", "beta"]) {
      data.users.push({
        id, role: "student", email: id + "@example.test", nickname: id, status: "active",
        locale: "en-GB", emailVerifiedAt: createdAt, createdAt, passwordHash: null,
      });
    }
  });
  const [a, b] = await Promise.all([createSession("alpha"), createSession("beta")]);
  const learner = (session: string) => available(new Request(url("me/features"), {
    headers: session ? { cookie: SESSION_COOKIE + "=" + session } : {},
  }));
  const staff = (path: string, method = "GET", body?: object, authorized = true) =>
    new Request(url("integration/" + path), {
      method,
      headers: { ...(authorized ? { authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
      body: body ? JSON.stringify({ actor, reason, ...body }) : undefined,
    });
  const param = (id: string) => ({ params: Promise.resolve({ id }) });
  const who = (id: string) => read<StudentDetails>(student(staff("students/" + id), param(id)));
  const globalView = () => read<FeatureSettingsResponse>(settings(staff("feature-access")));
  const change = (expectedVersion: string, enabled: boolean) => saveSettings(staff("feature-access", "PUT", {
    expectedVersion, features: { [feature]: { enabled } },
  }));
  const toggle = (off: boolean, authorized = true) =>
    emergency(staff("feature-access/emergency", "POST", { feature, off }, authorized));
  const override = (expectedVersion: string, value: OverrideValue) =>
    saveOverride(staff("students/alpha/feature-overrides", "PUT", {
      expectedVersion, overrides: { [feature]: value },
    }), param("alpha"));
  const exceptions = async () => {
    const list = await read<StudentListResponse>(listStudents(staff("students?special=" + feature)));
    assert.deepEqual(list.counts, { total: 2, active: 2, inactive: 0 });
    assert.equal(list.total, list.items.length);
    return list.items.map(row => [row.id, row.specialAccess]);
  };
  const rows = async () => (await db.query("SELECT user_id, feature, value FROM student_access_overrides ORDER BY user_id, feature")).rows;
  const policy = async () => (await db.query(
    "SELECT enabled, emergency_off IS NOT NULL AS stopped FROM student_access_globals WHERE feature=$1", [feature])).rows;
  const audit = async () => (await db.query("SELECT action, user_id FROM student_access_audit ORDER BY ordinal")).rows;
  async function expectAccess(alpha: string, beta: string) {
    for (const [session, expected] of [[a.token, alpha], [b.token, beta]]) {
      const { features } = await read<MyFeaturesResponse>(learner(session));
      assert.deepEqual(features[feature], { enabled: ["override_allow", "global_on"].includes(expected), reason: expected });
      assert.deepEqual(features.improve_tutor, { enabled: false, reason: "missing_prerequisite" });
    }
  }

  const initial = await globalView(), first = await who("alpha"), peer = await who("beta");
  assert.equal(first.id, "alpha");
  assert.equal(peer.id, "beta");
  await expectAccess("global_on", "global_on");
  assert.deepEqual(await exceptions(), []);
  assert.equal((await read<{ ok: boolean }>(learner(""), 401)).ok, false);
  assert.equal((await read<{ code: string }>(toggle(true, false), 401)).code, "invalid_token");
  assert.deepEqual(await globalView(), initial);

  const disabled = await read<FeatureSettingsResponse>(change(initial.version, false));
  assert.deepEqual(await policy(), [{ enabled: false, stopped: false }]);
  assert.equal((await read<{ code: string }>(change(initial.version, true), 409)).code, "version_conflict");
  assert.deepEqual(await globalView(), disabled);
  await expectAccess("global_off", "global_off");

  const allowed = await read<StudentDetails>(override(first.overridesVersion, "allow"));
  assert.notEqual(allowed.overridesVersion, first.overridesVersion);
  assert.equal((await read<{ code: string }>(override(first.overridesVersion, "deny"), 409)).code, "version_conflict");
  await expectAccess("override_allow", "global_off");
  const onlyAlpha = [{ user_id: "alpha", feature, value: "allow" }];
  assert.deepEqual(await rows(), onlyAlpha);
  assert.deepEqual(await exceptions(), [["alpha", [{ feature, value: "allow" }]]]);

  const stopped = await read<FeatureSettingsResponse>(toggle(true));
  await expectAccess("emergency_off", "emergency_off");
  assert.deepEqual(await policy(), [{ enabled: false, stopped: true }]);
  assert.deepEqual(await read(toggle(true)), stopped);
  assert.deepEqual(await rows(), onlyAlpha);
  const resumed = await read<FeatureSettingsResponse>(toggle(false));
  assert.deepEqual(await policy(), [{ enabled: false, stopped: false }]);
  await expectAccess("override_allow", "global_off");
  assert.deepEqual(await rows(), onlyAlpha);
  const other = (s: FeatureSettingsResponse) => s.features.find(x => x.feature === "improve_tutor");
  assert.deepEqual(other(resumed), other(initial));
  assert.deepEqual(await who("beta"), { ...peer, features: peer.features.map(x => x.feature === feature
    ? { ...x, enabled: false, reason: "global_off" } : x) });
  const actions = [
    { action: "feature_global.changed", user_id: null },
    { action: "feature_override.changed", user_id: "alpha" },
    { action: "feature_emergency.off", user_id: null },
    { action: "feature_emergency.resumed", user_id: null },
  ];
  assert.deepEqual(await audit(), actions);

  const reverted = await read<StudentDetails>(override(allowed.overridesVersion, "default"));
  assert.equal(reverted.features.find(x => x.feature === feature)?.override, "default");
  await expectAccess("global_off", "global_off");
  assert.deepEqual(await rows(), []);
  assert.deepEqual(await exceptions(), []);
  assert.deepEqual(await globalView(), { ...resumed, features: resumed.features.map(x => x.feature === feature
    ? { ...x, overrides: { allow: 0, deny: 0 }, eligibleDefault: x.eligibleDefault + 1 } : x) });
  assert.deepEqual(await audit(), [...actions, { action: "feature_override.changed", user_id: "alpha" }]);
});
