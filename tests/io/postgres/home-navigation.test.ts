import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { defaultPortalContent } from "@/lib/portalContent";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { clearCookies, installNextHeadersMock, SESSION_COOKIE, setCookie } from "../harness";

test("home navigation keeps locale and consent writes scoped to the current visitor", async t => {
  const database = process.env.DATABASE_URL;
  assert.ok(database);
  const schema = "home_" + randomUUID().replaceAll("-", "");
  const observer = new Client({ connectionString: database, ssl: false });
  const original = { ...process.env };
  await observer.connect();
  try {
    await observer.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(database);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: scoped.toString(), DATABASE_SSL: "0", STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
      PORTAL_COURSE_SOURCE: "store", REPORTING_ANALYTICS_APPROVED: "true", REPORTING_ANALYTICS_START_DATE: "2020-01-01",
    });
    installNextHeadersMock();
    clearCookies();
    const store = await import("@/services/productStore");
    const localeRoute = await import("@/app/api/me/locale/route");
    const events = await import("@/app/api/reporting/events/route");
    await ensureSchema();
    const course = defaultData().courses[0];
    const createdAt = "2020-01-01T00:00:00Z";
    const category = { id: "European Humanities", labels: { "en-GB": "Fixture humanities", "zh-CN": "合成人文" } } as const;
    await store.editProductData(data => {
      data.courses = [course, { ...course, id: "draft-only", slug: "draft-only", status: "draft" }];
      data.portalContent = { ...defaultPortalContent, categories: [category] };
      for (const id of ["home-member", "other-member"]) {
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: `${id}@local.test`, passwordHash: null, emailVerifiedAt: createdAt, createdAt });
      }
    });
    const token = (await store.createSession("home-member")).token;
    const origin = "https://portal.example.test";
    const setLocale = (locale: string) => localeRoute.POST(new Request(`${origin}/api/me/locale`, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ locale }),
    }));
    const users = async () => (await observer.query(`SELECT id, locale, xmin::text AS version
      FROM ${schema}.auth_users ORDER BY id`)).rows;
    const initial = await users();
    assert.deepEqual(initial.map(row => [row.id, row.locale]), [["home-member", "en-GB"], ["other-member", "en-GB"]]);

    await t.test("public navigation reads the configured languages and only published course identities", async () => {
      assert.deepEqual((await store.getPortalContent()).categories, [category]);
      assert.deepEqual((await store.listPublishedCourses()).map(row => row.id), [course.id]);
      assert.deepEqual(await users(), initial);
    });

    await t.test("a guest and an invalid language cannot write, and a signed-in switch is owner-scoped", async () => {
      assert.equal((await setLocale("zh-CN")).status, 401);
      setCookie(SESSION_COOKIE, token);
      assert.equal((await setLocale("unsupported")).status, 400);
      assert.deepEqual(await users(), initial);
      const localized = await setLocale("zh-CN");
      assert.equal(localized.status, 200);
      assert.deepEqual(await localized.json(), { ok: true, locale: "zh-CN" });
      const saved = await users();
      assert.deepEqual(saved.map(row => [row.id, row.locale]), [["home-member", "zh-CN"], ["other-member", "en-GB"]]);
      assert.equal((await setLocale("zh-CN")).status, 200);
      assert.deepEqual(await users(), saved, "a repeated choice must leave rows alone");
    });

    await t.test("withdrawing optional consent blocks both preflight and delivery without affecting the session", async () => {
      const endpoint = `${origin}/api/reporting/events`;
      const visitorId = randomUUID();
      const makeEvent = (id: string, consent?: "optional" | "essential", session?: string, context?: string) => {
        const headers = new Headers({ origin, "user-agent": "Fixture browser" });
        if (session || consent) headers.set("cookie", [session ? `${SESSION_COOKIE}=${session}` : "", consent ? `lg_analytics_consent=${consent}` : ""].filter(Boolean).join("; "));
        if (context) headers.set("x-reporting-context", context);
        return new Request(endpoint, { method: "POST", headers, body: JSON.stringify({ id, visitorId, type: "visit" }) });
      };
      const ids = { absent: randomUUID(), guest: randomUUID(), member: randomUUID(), revoked: randomUUID() };
      assert.equal((await events.POST(makeEvent(ids.absent))).status, 403);
      const guestRequest = () => makeEvent(ids.guest, "optional");
      assert.equal((await events.POST(guestRequest())).status, 204);
      assert.equal((await events.POST(guestRequest())).status, 204);
      const approval = await events.GET(new Request(endpoint, { headers: {
        cookie: `${SESSION_COOKIE}=${token}; lg_analytics_consent=optional`, "x-reporting-event": ids.member,
      } }));
      assert.equal(approval.status, 200);
      const context = approval.headers.get("x-reporting-context");
      assert.ok(context);
      assert.equal((await events.POST(makeEvent(ids.member, "optional", token, context))).status, 204);
      const withdrawn = await events.GET(new Request(endpoint, { headers: {
        cookie: `${SESSION_COOKIE}=${token}; lg_analytics_consent=essential`, "x-reporting-event": ids.revoked,
      } }));
      assert.equal(withdrawn.status, 403);
      assert.equal((await events.POST(makeEvent(ids.revoked, "essential", token, context))).status, 403);
      assert.equal((await setLocale("zh-CN")).status, 200, "the authenticated navigation session remains usable");
      const { rows } = await observer.query(`SELECT event_id, event_type, student_id, course_id, lesson_id
        FROM ${schema}.reporting_page_events ORDER BY student_id NULLS FIRST`);
      assert.deepEqual(rows, [
        { event_id: ids.guest, event_type: "visit", student_id: null, course_id: null, lesson_id: null },
        { event_id: ids.member, event_type: "visit", student_id: "home-member", course_id: null, lesson_id: null },
      ]);
    });
  } finally {
    clearCookies();
    await getPool().end();
    await observer.query(`DROP SCHEMA ${schema} CASCADE`);
    await observer.end();
    process.env = original;
  }
});
