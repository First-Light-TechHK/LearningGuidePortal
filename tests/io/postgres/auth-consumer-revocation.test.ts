import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE, clearCookies, getCookie, installNextHeadersMock, jsonRequest, setCookie, takeSetCookie } from "../harness";

const origin = "http://localhost:3000";
const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0";
const mobile = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1";

test("password change revokes both old devices at the learner API boundaries", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "auth_consumers_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=1500`);
  Object.assign(process.env, {
    APP_ENV: "DEV", DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres",
    STUDY_GROUP_STORE: "postgres", PORTAL_COURSE_SOURCE: "store", ADMIN_HOSTS: "admin.example.test", NEXT_PUBLIC_APP_URL: origin,
    LIVEKIT_PROJECTS_JSON: "", LIVEKIT_PROJECTS_SECRET_ID: "", SMTP_HOST: "",
  });
  installNextHeadersMock();
  clearCookies();
  try {
    const { editProductData } = await import("@/repositories/productRepository");
    const { registerUser, issueEmailVerificationToken, verifyEmailToken } = await import("@/services/productStore");
    const { GET: overview } = await import("@/app/api/my-learning/overview/route");
    const { PATCH: settings } = await import("@/app/api/my-learning/settings/route");
    const { POST: login } = await import("@/app/api/auth/login/route");
    const { POST: analytics } = await import("@/app/api/my-learning/notifications/analytics/route");
    const { POST: leave } = await import("@/app/api/study-groups/[groupId]/leave/route");
    const { portalRoute } = await import("../../../scripts/portal-routes");
    const { handle } = await import("../../../scripts/portal-worker");
    const ownerEmail = "owner@example.test", peerEmail = "peer@example.test";
    const oldPassword = randomUUID(), newPassword = randomUUID(), peerPassword = randomUUID();
    const at = new Date().toISOString(), groupId = "study-group", noticeId = "private-notice";
    const context = { params: Promise.resolve({ groupId }) };
    const overviewPath = "/api/my-learning/overview?locale=en-GB";
    const noticePath = "/api/my-learning/notifications?filter=all&limit=20&locale=en-GB";
    const minePath = "/api/study-groups?view=mine";
    const markPath = "/api/my-learning/notifications/read";
    const analyticsPath = "/api/my-learning/notifications/analytics";
    const leavePath = `/api/study-groups/${groupId}/leave`;

    await ensureSchema();
    const owner = await registerUser({ email: ownerEmail, password: oldPassword, nickname: "Learner Owner" });
    const peer = await registerUser({ email: peerEmail, password: peerPassword, nickname: "Peer Learner" });
    for (const user of [owner, peer]) await verifyEmailToken(await issueEmailVerificationToken(user.id));
    const courseId = await editProductData(data => {
      const course = data.courses[0];
      assert.ok(course);
      data.studyRecords.push({ id: "private-progress", userId: owner.id, courseId: course.id,
        accessContext: "entitled", startedAt: at, updatedAt: at, currentLessonId: null,
        totalSeconds: 12, progress: 0, completedAt: null });
      data.notifications.push({ id: noticeId, userId: owner.id, title: "Owner notice", body: "Private fixture",
        category: "course", language: "en", readAt: null, createdAt: at });
      return course.id;
    });
    await control.query(`INSERT INTO ${schema}.study_groups (id,title,course_id,about,host_user_id,status,created_at,updated_at)
      VALUES ($1,'Fixture group',$2,'Private membership fixture',$3,'active',$4,$4)`, [groupId, courseId, peer.id, at]);
    await control.query(`INSERT INTO ${schema}.study_group_memberships (id,group_id,user_id,role,joined_at)
      VALUES ('host-membership',$1,$2,'host',$4), ('owner-membership',$1,$3,'member',$4)`, [groupId, peer.id, owner.id, at]);

    function request(method: string, path: string, token?: string, body?: unknown, agent = desktop) {
      clearCookies();
      if (token) setCookie(SESSION_COOKIE, token);
      if (path === analyticsPath) setCookie("lg_analytics_consent", "optional");
      return jsonRequest(method, origin + path, body, { "user-agent": agent });
    }

    async function signIn(email: string, password: string, agent = desktop) {
      const response = await login(request("POST", "/api/auth/login", undefined, { email, password }, agent));
      assert.equal(response.status, 200);
      takeSetCookie(response);
      const token = getCookie(SESSION_COOKIE);
      assert.ok(token, "the authorized login must issue a session cookie");
      return token;
    }

    function workerRequest(method: string, path: string, token: string, json?: unknown) {
      const body = json === undefined ? undefined : new TextEncoder().encode(JSON.stringify(json));
      const headers = { origin, host: "localhost:3000", cookie: `${SESSION_COOKIE}=${token}`,
        ...(body ? { "content-length": String(body.byteLength), "content-type": "application/json" } : {}) };
      const route = portalRoute(method, path, headers);
      assert.ok(route, `missing production worker route: ${path}`);
      return handle({ id: 1, method, route, url: origin + path, headers, body });
    }

    async function verifyWorkerOverview(token: string, expected: unknown, otherSession: string) {
      // The job's cookie must win even if the Next test harness has a different learner.
      setCookie(SESSION_COOKIE, otherSession);
      const response = await workerRequest("GET", overviewPath, token);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control") ?? "", /\bprivate\b/i);
      assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/i);
      assert.match(response.headers.get("vary") ?? "", /\bcookie\b/i);
      assert.equal(response.headers.has("set-cookie"), false);
      assert.deepEqual(await response.json(), expected);
      clearCookies();
    }

    async function verifyOwnerReads(token: string) {
      const learning = await overview(new NextRequest(request("GET", overviewPath, token)));
      assert.equal(learning.status, 200);
      const page = await learning.json();
      assert.equal(page.user.id, owner.id);
      assert.ok(page.overview.courses.some((card: { courseId: string }) => card.courseId === courseId));
      await verifyWorkerOverview(token, page, peerToken);
      const inbox = await workerRequest("GET", noticePath, token);
      assert.equal(inbox.status, 200);
      assert.ok((await inbox.json()).items.some((item: { id: string }) => item.id === noticeId));
      const groups = await workerRequest("GET", minePath, token);
      assert.equal(groups.status, 200);
      assert.deepEqual((await groups.json()).data.map((group: { id: string; role: string }) => [group.id, group.role]), [[groupId, "member"]]);
    }

    const first = await signIn(ownerEmail, oldPassword), second = await signIn(ownerEmail, oldPassword, mobile);
    const peerToken = await signIn(peerEmail, peerPassword);
    await verifyOwnerReads(first);
    await verifyOwnerReads(second);
    const invalid = await workerRequest("GET", "/api/my-learning/overview?locale=fr", first);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "invalid_locale");
    // Put both old cookies into the legacy snapshot so a fallback bug could revive them.
    await editProductData(() => undefined);
    const rotation = await settings(request("PATCH", "/api/my-learning/settings", first, { currentPassword: oldPassword, newPassword }));
    assert.equal(rotation.status, 200);
    assert.equal((await rotation.json()).user.id, owner.id);
    const authRows = await control.query(`SELECT user_id FROM ${schema}.auth_sessions ORDER BY user_id`);
    assert.deepEqual(authRows.rows, [{ user_id: peer.id }]);

    const markBody = { notificationId: noticeId, read: true };
    const click = { event: "notification_item_clicked", notificationId: noticeId };
    for (const token of [first, second]) {
      assert.equal((await overview(new NextRequest(request("GET", overviewPath, token)))).status, 401);
      setCookie(SESSION_COOKIE, peerToken);
      const revoked = await workerRequest("GET", overviewPath, token);
      assert.equal(revoked.status, 401);
      const deniedPage = await revoked.json();
      assert.equal(deniedPage.ok, false);
      assert.equal(deniedPage.user, undefined);
      assert.equal(deniedPage.overview, undefined);
      clearCookies();
      assert.equal((await workerRequest("GET", noticePath, token)).status, 401);
      assert.equal((await workerRequest("POST", markPath, token, markBody)).status, 401);
      assert.equal((await analytics(request("POST", analyticsPath, token, click))).status, 401);
      assert.equal((await workerRequest("GET", minePath, token)).status, 401);
      assert.equal((await leave(request("POST", leavePath, token), context)).status, 401);
    }
    const effects = async () => (await control.query(`SELECT
      (SELECT payload->>'readAt' FROM ${schema}.orm_rows WHERE table_name='notifications' AND id=$1) IS NOT NULL AS marked,
      (SELECT count(*)::int FROM ${schema}.notification_interaction_events WHERE user_id=$2 AND notification_id=$1) AS clicks,
      (SELECT left_at IS NOT NULL FROM ${schema}.study_group_memberships WHERE user_id=$2 AND group_id=$3) AS departed,
      (SELECT left_at IS NULL FROM ${schema}.study_group_memberships WHERE user_id=$4 AND group_id=$3) AS host_stays`,
    [noticeId, owner.id, groupId, peer.id])).rows[0];
    assert.deepEqual(await effects(), { marked: false, clicks: 0, departed: false, host_stays: true });

    const peerPage = await overview(new NextRequest(request("GET", overviewPath, peerToken)));
    assert.equal(peerPage.status, 200);
    const peerDashboard = await peerPage.json();
    assert.equal(peerDashboard.user.id, peer.id);
    assert.equal(peerDashboard.overview.courses.length, 0);
    await verifyWorkerOverview(peerToken, peerDashboard, first);
    const peerInbox = await workerRequest("GET", noticePath, peerToken);
    assert.equal(peerInbox.status, 200);
    assert.equal((await peerInbox.json()).items.some((item: { id: string }) => item.id === noticeId), false);
    const denied = await login(request("POST", "/api/auth/login", undefined, { email: ownerEmail, password: oldPassword }));
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.has("set-cookie"), false);

    const fresh = await signIn(ownerEmail, newPassword);
    await verifyOwnerReads(fresh);
    assert.equal((await workerRequest("POST", markPath, fresh, markBody)).status, 200);
    assert.equal((await analytics(request("POST", analyticsPath, fresh, click))).status, 204);
    assert.equal((await leave(request("POST", leavePath, fresh), context)).status, 200);
    assert.deepEqual(await effects(), { marked: true, clicks: 1, departed: true, host_stays: true });
  } finally {
    clearCookies();
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
