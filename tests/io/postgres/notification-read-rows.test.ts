import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { portalRoute } from "../../../scripts/portal-routes";
import { handle } from "../../../scripts/portal-worker";
import { POST } from "@/app/api/my-learning/notifications/read/route";
import { GET } from "@/app/api/my-learning/notifications/route";
import { readLearnerInboxPage, readLearnerUnread } from "@/repositories/notificationRows";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { createSession } from "@/services/loginSessions";
import { decodeCursor, notificationEmailRow } from "@/services/notifications/core";
import { listLearnerNotifications, setNotificationRead, unreadNotificationCount } from "@/services/notifications/service";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("marking a learner notification and recording its transition are atomic", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "notice_read_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  // Two independent writers plus a reader in this single-pool fixture.
  Object.assign(process.env, { PORTAL_DB_CONNECTION_BUDGET: "3", PORTAL_DB_MAX_PROCESSES: "1", PORTAL_API_WORKERS: "" });
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 181 * 86400000).toISOString();
  const learner = { id: "learner", nickname: "Student", locale: "en-GB", status: "active", role: "student",
    passwordHash: null, email: "owner@example.test", emailVerifiedAt: old, createdAt: old } as const;
  const first = { id: "first", userId: learner.id, title: "Title", body: "Body", category: "support", language: "en",
    eventKey: "preserve", readAt: null, createdAt: now } as const;
  const mark = (id: string, read: boolean) => setNotificationRead(learner.id, id, read);
  try {
    await ensureSchema();
    await editProductData(data => {
      data.users.push(learner, { ...learner, id: "other", email: "other@example.test" });
      data.notifications = [
        first, { ...first, id: "second", eventKey: "second" },
        { ...first, id: "foreign", userId: "other" },
        { ...first, id: "stale", createdAt: old },
        { ...first, id: "withdrawn", withdrawnAt: now },
        { ...first, id: "test", isTest: true },
        { ...first, id: "legacy", category: undefined },
      ];
      const pending = notificationEmailRow(data.notifications[0]);
      pending.params = { ticket_subject: "synthetic" };
      pending.emailClaimedAt = now;
      data.notificationLog = [{ id: "mail", notificationId: first.id, userId: learner.id,
        channel: "email", status: "sent", failureReason: null, occurredAt: now, isTest: false, eventKey: "email-only" }];
    });
    const { token } = await createSession(learner.id);
    const origin = "http://localhost:3014";
    const headers = { origin, cookie: "learning_guide_session=" + token, "content-type": "application/json" };
    const post = (notificationId: string) => POST(new Request(origin + "/api/my-learning/notifications/read", {
      method: "POST", headers, body: JSON.stringify({ notificationId, read: true }),
    }));
    const before = await readProductData();
    assert.equal(await unreadNotificationCount(learner.id), 2);
    await t.test("waiting for notification log order leaves pool capacity for another learner", async () => {
      const pool = getPool();
      const blocked = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype='advisory' AND NOT granted AND classid=719309
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rows[0].n;
      await admin.query("BEGIN");
      await admin.query("SELECT pg_advisory_xact_lock(719309, hashtext('scheduler'))");
      const writes = Promise.allSettled([
        mark("missing", true),
        ...Array.from({ length: pool.options.max! + 1 }, () => mark("first", false)),
      ]);
      try {
        const deadline = Date.now() + 1000;
        while (!await blocked() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.ok(await blocked(), "a writer must actually be waiting for the external lock");
        // This must finish before the lock holder is released, without a writer timing out.
        assert.equal(await unreadNotificationCount("other"), 1);
        assert.equal(await blocked(), 1, "only the head writer should occupy a connection");
      } finally {
        await admin.query("ROLLBACK");
        await writes;
      }
      const [missing, ...remaining] = await writes;
      assert.equal(missing.status, "rejected");
      assert.ok(remaining.every(item => item.status === "fulfilled"), "a failure must not strand later writes");
    });
    await t.test("the owner sees one transition for concurrent retries while the base snapshot is unavailable", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const responses = await Promise.all(["first", "first", "first", "foreign", "missing"].map(post));
        assert.deepEqual(responses.map(r => r.status), [200, 200, 200, 404, 404]);
        const bodies = await Promise.all(responses.slice(0, 3).map(r => r.json()));
        assert.ok(bodies[0].notification.readAt);
        for (const b of bodies) {
          assert.deepEqual(b, { ok: true, notification: { id: "first", read: true, readAt: bodies[0].notification.readAt }, unreadCount: 1 });
        }
        const inbox = await GET(new Request(origin + "/api/my-learning/notifications?filter=unread", { headers }));
        assert.equal(inbox.status, 200);
        const view = await inbox.json();
        assert.equal(view.unreadCount, 1);
        assert.deepEqual(view.items.map((item: { id: string }) => item.id), ["second"]);
      } finally {
        await admin.query("ROLLBACK");
      }
      const after = await readProductData();
      const { readAt, ...unchanged } = after.notifications[0];
      assert.ok(readAt);
      assert.deepEqual({ ...unchanged, readAt: null }, before.notifications[0]);
      assert.deepEqual(after.notifications.slice(1), before.notifications.slice(1));
      assert.equal(after.notificationLog?.length, 2);
      assert.equal(after.notificationLog?.[0].analyticsEvent, "notification_marked_read");
      assert.deepEqual(after.notificationLog?.slice(1), before.notificationLog);
    });
    await t.test("two toggles have a serial unread count and the same log order after compaction", async () => {
      const [a, b] = await Promise.all([mark("first", false), mark("second", true)]);
      assert.ok((a.unreadCount === 2 && b.unreadCount === 1) || (a.unreadCount === 1 && b.unreadCount === 0));
      assert.equal(await unreadNotificationCount(learner.id), 1);
      const previous = await readProductData();
      const changes = previous.notificationLog!.slice(0, 2);
      assert.deepEqual(changes.map(log => log.notificationId), a.unreadCount === 2 ? ["second", "first"] : ["first", "second"]);
      assert.equal(changes.find(log => log.notificationId === "first")?.status, "delivered");
      assert.equal(changes.find(log => log.notificationId === "second")?.status, "read");
      await editProductData(() => undefined);
      const reloaded = await readProductData();
      assert.deepEqual(reloaded.notificationLog, previous.notificationLog);
      assert.deepEqual(reloaded.notifications, previous.notifications);
    });
    await t.test("a failed audit write rolls back the read state", async () => {
      const previous = await readProductData();
      await query(`ALTER TABLE orm_rows ADD CONSTRAINT reject_read_log CHECK
        (table_name <> 'notificationLog' OR payload->>'analyticsEvent' IS DISTINCT FROM 'notification_marked_read') NOT VALID`);
      try {
        await assert.rejects(mark("first", true), { code: "23514" });
      } finally {
        await query("ALTER TABLE orm_rows DROP CONSTRAINT reject_read_log");
      }
      const after = await readProductData();
      assert.deepEqual(after.notifications, previous.notifications);
      assert.deepEqual(after.notificationLog, previous.notificationLog);
    });
    await t.test("a legacy snapshot write invalidates row coverage and the next read sees the fallback change", async () => {
      await query("UPDATE app_files SET updated_at=NOW() WHERE path='learning_guide/product.json'");
      assert.equal((await query("SELECT 1 FROM product_row_state")).rowCount, 0);
      const result = await mark("first", true);
      assert.equal(result.unreadCount, 0);
      assert.equal((await readProductData()).notifications[0].readAt, result.notification.readAt);
    });
    await t.test("worker and Next share the same inbox, owner checks and single transition log", async () => {
      const inbox = "/api/my-learning/notifications";
      const host = "learn.example.test";
      async function dispatch(path: string, body?: unknown, origin = "https://" + host) {
        const method = body ? "POST" : "GET";
        const bytes = body ? new TextEncoder().encode(JSON.stringify(body)) : undefined;
        const requestHeaders = { ...headers, host, origin, ...(bytes ? { "content-length": String(bytes.byteLength) } : {}) };
        const route = portalRoute(method, path, requestHeaders);
        assert.ok(route);
        return handle({ id: 1, method, route, url: "https://" + host + path, headers: requestHeaders, body: bytes });
      }
      await mark("first", true);
      await mark("second", true);
      const beforeWorker = await readProductData();
      const body = { notificationId: "first", read: false };
      assert.equal((await dispatch(inbox + "/read", body, "https://foreign.example.test")).status, 403);
      assert.equal((await dispatch(inbox + "/read", { ...body, notificationId: "foreign" })).status, 404);
      assert.equal((await dispatch(inbox + "/read", { ...body, read: "false" })).status, 400);
      assert.equal((await dispatch(inbox + "?limit=0")).status, 400);
      assert.deepEqual((await readProductData()).notificationLog, beforeWorker.notificationLog);
      const updated = await dispatch(inbox + "/read", body);
      assert.equal(updated.status, 200);
      assert.equal(updated.headers.get("vary"), "Cookie");
      const receipt = await updated.json();
      assert.deepEqual(receipt, { ok: true, notification: { id: "first", read: false, readAt: null }, unreadCount: 1 });
      const replay = await POST(new Request(origin + inbox + "/read", { method: "POST", headers, body: JSON.stringify(body) }));
      assert.deepEqual(await replay.json(), receipt);
      const view = await dispatch(inbox + "?filter=unread&limit=1&locale=zh-CN");
      assert.equal(view.status, 200);
      assert.equal(view.headers.get("vary"), "Cookie");
      assert.equal(view.headers.get("cache-control"), "private, no-store");
      const page = await view.json();
      assert.equal(page.unreadCount, 1);
      assert.deepEqual(page.items.map((n: { id: string }) => n.id), ["first"]);
      assert.equal(page.items[0].categoryLabel, "客服");
      const afterWorker = await readProductData();
      assert.equal(afterWorker.notificationLog?.[0].analyticsEvent, "notification_marked_unread");
      assert.deepEqual(afterWorker.notificationLog?.slice(1), beforeWorker.notificationLog);
    });
    await t.test("the bell and center share the persisted read state, with origin and owner checks", async () => {
      const inbox = "/api/my-learning/notifications";
      const request = { notificationId: "first", read: false };
      const update = (body: unknown, source = origin) => POST(new Request(origin + inbox + "/read", {
        method: "POST", headers: { ...headers, origin: source }, body: JSON.stringify(body),
      }));
      const list = (params: string) => GET(new Request(origin + inbox + "?" + params, { headers }));
      await mark("first", true);
      await mark("second", true);
      const before = await readProductData();
      assert.equal((await update(request, "https://foreign.example.test")).status, 403);
      assert.equal((await update({ ...request, notificationId: "foreign" })).status, 404);
      assert.equal((await update({ ...request, read: "false" })).status, 400);
      assert.equal((await list("limit=0")).status, 400);
      assert.deepEqual((await readProductData()).notificationLog, before.notificationLog);

      const updated = await update(request);
      assert.equal(updated.status, 200);
      const receipt = await updated.json();
      assert.deepEqual(receipt, { ok: true, notification: { id: "first", read: false, readAt: null }, unreadCount: 1 });
      assert.deepEqual(await (await update(request)).json(), receipt);
      const center = await listLearnerNotifications(learner.id, { filter: "all", limit: 20, language: "en" });
      const response = await list("filter=unread&limit=5&locale=zh-CN");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const bell = await response.json();
      assert.equal(bell.unreadCount, 1);
      assert.equal(center.unreadCount, 1);
      assert.equal(center.items.find(item => item.id === "first")?.readAt, null);
      assert.deepEqual(bell.items.map((item: { id: string }) => item.id), ["first"]);
      assert.equal(bell.items[0].categoryLabel, "客服");
      const after = await readProductData();
      assert.equal(after.notificationLog?.[0].analyticsEvent, "notification_marked_unread");
      assert.deepEqual(after.notificationLog?.slice(1), before.notificationLog);
    });

    await t.test("a blocked read transition does not stall another learner or reorder their audit entries", async () => {
      const previous = await readProductData();
      assert.equal(previous.notifications.find(n => n.id === "first")?.readAt, null);
      assert.equal(previous.notifications.find(n => n.id === "foreign")?.readAt, null);
      const blocked = async () => (await admin.query(`SELECT EXISTS (
        SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
      ) AS waiting`)).rows[0].waiting;

      let pending, otherReadAt;
      await admin.query("BEGIN");
      try {
        const locked = await admin.query(`SELECT id FROM ${schema}.orm_rows
          WHERE table_name='notifications' AND id='first' FOR UPDATE`);
        assert.equal(locked.rowCount, 1);
        // Observe the actual row wait before starting B. Catch A's lock timeout
        // immediately, even if a global writer queue holds B until A fails.
        pending = Promise.allSettled([mark("first", true)]);
        const deadline = Date.now() + 1000;
        while (!await blocked() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.ok(await blocked(), "the first learner must be waiting on the held row");
        const other = await setNotificationRead("other", "foreign", true);
        assert.equal(other.unreadCount, 0);
        otherReadAt = other.notification.readAt;
        assert.ok(otherReadAt);
        const committed = await admin.query(`SELECT payload->>'readAt' AS stamp FROM ${schema}.orm_rows
          WHERE table_name='notifications' AND id='foreign'`);
        assert.equal(committed.rows[0].stamp, otherReadAt);
        assert.ok(await blocked(), "the other learner must commit while the first is still waiting");
      } finally {
        await admin.query("ROLLBACK");
        await pending;
      }

      const [a] = await pending;
      if (a.status === "rejected") throw a.reason;
      assert.equal(a.value.unreadCount, 0);
      const readAt = a.value.notification.readAt;
      assert.ok(readAt);
      assert.deepEqual(await mark("first", true), a.value);
      const after = await readProductData();
      assert.deepEqual(after.notifications, previous.notifications.map(n =>
        n.id === "first" ? { ...n, readAt } : n.id === "foreign" ? { ...n, readAt: otherReadAt } : n));
      // B committed first. The newest transition is A, even if it started earlier.
      assert.deepEqual(after.notificationLog?.slice(0, 2).map(log =>
        [log.userId, log.notificationId, log.analyticsEvent, log.occurredAt]), [
        [learner.id, "first", "notification_marked_read", readAt],
        ["other", "foreign", "notification_marked_read", otherReadAt],
      ]);
      assert.deepEqual(after.notificationLog?.slice(2), previous.notificationLog);
    });

    await t.test("two learners reaching log allocation together keep distinct positions and leave read capacity", async () => {
      const previous = await readProductData();
      const position = async () => (await admin.query(`SELECT study_position, payload->>'notificationId' AS id
        FROM ${schema}.orm_rows WHERE table_name='notificationLog'
        ORDER BY study_position ASC NULLS LAST LIMIT 2`)).rows;
      const priorMinimum = BigInt((await position())[0].study_position);
      const waiters = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype='advisory' AND NOT granted AND classid=719312 AND objid=1
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rows[0].n;

      await admin.query("BEGIN");
      await admin.query("SELECT pg_advisory_xact_lock(719312, 1)");
      const writes = Promise.allSettled([mark("first", false), setNotificationRead("other", "foreign", false)]);
      try {
        const deadline = Date.now() + 1000;
        while (await waiters() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(await waiters(), 2, "both independent changes must reach the final append");
        assert.equal(await unreadNotificationCount("other"), 0, "uncommitted transitions are hidden");
      } finally {
        await admin.query("ROLLBACK");
        await writes;
      }
      for (const result of await writes) {
        if (result.status === "rejected") throw result.reason;
        assert.equal(result.value.unreadCount, 1);
      }
      const head = await position();
      assert.deepEqual(head.map(x => BigInt(x.study_position)), [priorMinimum - BigInt(2), priorMinimum - BigInt(1)]);
      assert.deepEqual(head.map(x => x.id).sort(), ["first", "foreign"]);
      const current = await readProductData();
      assert.deepEqual(current.notificationLog?.slice(0, 2).map(item => item.notificationId), head.map(x => x.id));
      assert.deepEqual(current.notificationLog?.slice(2), previous.notificationLog);
    });

    await t.test("blocked writes from more inboxes than pool slots still allow an unrelated read", async () => {
      const [reader, ...writers] = Array.from({ length: 5 }, (_, i) => ({
        ...first, id: "held-" + i, userId: "inbox-" + i, eventKey: "held-" + i,
      }));
      assert.ok(writers.length > getPool().options.max!, "the writes must exceed the pool budget");
      await editProductData(data => {
        for (const notice of [reader, ...writers]) {
          data.users.push({ ...learner, id: notice.userId, email: notice.userId + "@example.test" });
          data.notifications.push(notice);
        }
      });

      // Hold only the target rows. A read that succeeds after a writer times out must fail this test.
      const waiting = async () => (await admin.query(`SELECT EXISTS (
        SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
      ) AS waiting`)).rows[0].waiting;
      await admin.query("BEGIN");
      let pending;
      try {
        const locked = await admin.query(`SELECT id FROM ${schema}.orm_rows
          WHERE table_name='notifications' AND id=ANY($1::text[]) FOR UPDATE`, [writers.map(n => n.id)]);
        assert.equal(locked.rowCount, writers.length);
        pending = Promise.allSettled(writers.map(n => setNotificationRead(n.userId, n.id, true)));
        const deadline = Date.now() + 1000;
        while (!await waiting() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.ok(await waiting(), "no writer reached the locked rows");
        assert.equal(await unreadNotificationCount(reader.userId), 1);
        assert.ok(await waiting(), "the reader must finish while writes are blocked");
      } finally {
        await admin.query("ROLLBACK");
        await pending;
      }

      for (const result of await pending) {
        if (result.status === "rejected") throw result.reason;
        assert.equal(result.value.unreadCount, 0);
      }
      const after = await readProductData();
      for (const notice of [reader, ...writers]) {
        const row = after.notifications.find(n => n.id === notice.id);
        assert.equal(row?.userId, notice.userId);
        assert.equal(Boolean(row?.readAt), notice !== reader);
        const changes = after.notificationLog?.filter(log => log.notificationId === notice.id);
        assert.deepEqual(changes?.map(log => [log.userId, log.analyticsEvent]),
          notice === reader ? [] : [[notice.userId, "notification_marked_read"]]);
      }
    });

    await t.test("5 and 20 item pages use the same counts, and a cursor preserves complete ordered coverage", async () => {
      const pager = { ...learner, id: "pager", email: "pager@example.test" };
      const ids = Array.from({ length: 23 }, (_, i) => `page-${String(i).padStart(2, "0")}`);
      await editProductData(data => {
        data.users.push(pager);
        data.notifications.push(...ids.map((id, i) => ({ ...first, userId: pager.id, id,
          readAt: i === 4 ? now : null, isTest: i === 3,
        })));
      });
      const { token: pagerToken } = await createSession(pager.id);
      const inbox = "filter=all&locale=en-GB";
      const list = async (query: string) => {
        const response = await GET(new Request(origin + "/api/my-learning/notifications?" + query, {
          headers: { cookie: "learning_guide_session=" + pagerToken },
        }));
        assert.equal(response.status, 200);
        return response.json();
      };
      const expected = ids.toReversed();
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const bell = await list(inbox + "&limit=5");
        const center = await listLearnerNotifications(pager.id, { limit: 20, language: "en" });
        assert.equal(bell.items.length, 5);
        assert.equal(center.items.length, 20);
        assert.equal(bell.unreadCount, 21);
        assert.equal(center.unreadCount, 21);
        assert.equal(await unreadNotificationCount(pager.id), 21);
        assert.equal(bell.total, 23);
        assert.equal(center.total, 23);
        assert.deepEqual(bell.items.map((item: { id: string }) => item.id), expected.slice(0, 5));
        assert.equal(typeof center.nextCursor, "string");
        const last = await list(inbox + "&limit=20&cursor=" + encodeURIComponent(center.nextCursor!));
        assert.equal(last.total, 23);
        assert.equal(last.nextCursor, null);
        assert.deepEqual([...center.items, ...last.items].map((item: { id: string }) => item.id), expected);
        const unread = await list("filter=unread&limit=50");
        assert.equal(unread.total, 21);
        assert.equal(unread.unreadCount, 21);
        assert.deepEqual(unread.items.map((item: { id: string }) => item.id), expected.filter(id => !["page-03", "page-04"].includes(id)));
      } finally {
        await admin.query("ROLLBACK");
      }
    });
    await t.test("settings bell and center fetch one bounded page and use exact retention and unread counts", async () => {
      const owner = { ...learner, id: "ordinary-pager", email: "ordinary-pager@example.test", locale: "zh-CN" as const };
      const recent = new Date(Date.now() - 60_000).toISOString();
      const instant = new Date();
      const cutoff = new Date(instant.getTime() - 180 * 86_400_000).toISOString();
      const expired = new Date(Date.parse(cutoff) - 1).toISOString();
      const ids = Array.from({ length: 23 }, (_, i) => `notification_1798323000000_${i.toString(16).padStart(8, "0")}`);
      await editProductData(data => {
        data.users.push(owner);
        data.notifications.push(...ids.map((id, i) => ({ ...first, id, userId: owner.id, createdAt: recent,
          readAt: i === 4 ? recent : null, isTest: i === 3, withdrawnAt: i === 2 ? recent : null,
        })),
        { ...first, id: "notification_1798323000000_eeeeeeee", userId: owner.id, createdAt: cutoff },
        { ...first, id: "notification_1798323000000_ffffffff", userId: owner.id, createdAt: expired });
      });
      const { token: ownerToken } = await createSession(owner.id);
      const expected = ids.toReversed().filter(id => id !== ids[2]);
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const bounded = await readLearnerInboxPage(owner.id, cutoff, 5, false, null);
        assert.ok(bounded);
        assert.deepEqual(bounded.notifications.map(row => row.id), expected.slice(0, 6));
        assert.equal(bounded.total, 23);
        assert.equal(bounded.unreadCount, 21);
        const bellResponse = await GET(new Request(origin + "/api/my-learning/notifications?filter=all&limit=5&locale=zh-CN", {
          headers: { cookie: "learning_guide_session=" + ownerToken, referer: origin + "/zh-CN/account/my-learning/settings" },
        }));
        assert.equal(bellResponse.status, 200);
        const bell = await bellResponse.json();
        assert.deepEqual(bell.items.map((row: { id: string }) => row.id), expected.slice(0, 5));
        assert.equal(bell.items[0].categoryLabel, "客服");
        // Use one mocked business instant for exact millisecond boundaries across pages.
        const options = { now: instant, limit: 20, language: "en" } as const;
        const center = await listLearnerNotifications(owner.id, options);
        assert.equal(center.unreadCount, 21);
        assert.equal(center.total, 23);
        assert.equal(center.items[0].categoryLabel, "Support");
        assert.deepEqual(center.items.map(row => row.id), expected.slice(0, 20));
        const cursor = decodeCursor(center.nextCursor);
        assert.ok(cursor);
        const tail = await listLearnerNotifications(owner.id, { ...options, cursor: center.nextCursor });
        assert.deepEqual(tail.items.map(row => row.id), [...expected.slice(20), "notification_1798323000000_eeeeeeee"]);
        assert.equal(tail.nextCursor, null);
        const unread = await listLearnerNotifications(owner.id, { ...options, filter: "unread", limit: 50 });
        assert.equal(unread.total, 21);
        assert.equal(unread.unreadCount, 21);
        assert.ok(unread.items.every(item => item.unread));
        assert.ok(!unread.items.some(item => item.id === "notification_1798323000000_ffffffff"));
        const target = expected[0];
        const [toggle, readPage] = await Promise.all([
          setNotificationRead(owner.id, target, true),
          listLearnerNotifications(owner.id, options),
        ]);
        assert.equal(toggle.unreadCount, 19);
        assert.equal(readPage.unreadCount, readPage.items[0].unread ? 21 : 20);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("a bell page avoids unrelated template data and unread counts exclude resolved rows", async () => {
      const owner = "template-pager";
      await editProductData(data => {
        data.users.push({ ...learner, id: owner, email: "template-pager@example.test" });
        data.notifications.push(...Array.from({ length: 10 }, (_, i) => ({
          ...first, id: "notification_1798323000001_0000000" + i, userId: owner, eventKey: "item-" + i,
          templateId: i === 0 ? "SUB_SUCCESS" : undefined, isTest: i === 1,
          readAt: i === 2 ? now : i === 4 ? "" : null, withdrawnAt: i === 3 ? now : null,
        })));
      });
      const bell = await readLearnerInboxPage(owner, old, 5, false, null);
      const all = await readLearnerInboxPage(owner, old, 50, false, null);
      assert.ok(bell && all);
      assert.equal(bell.unreadCount, all.unreadCount);
      assert.equal(all.notificationTemplates?.[0]?.id, "SUB_SUCCESS");
      assert.deepEqual(bell.notificationTemplates, []);
      const candidates = await readLearnerUnread(owner);
      assert.ok(candidates);
      assert.ok(candidates.notifications.every(item => !item.readAt && !item.isTest && !item.withdrawnAt));
      assert.equal(candidates.notifications.length, 7);
      assert.equal(await unreadNotificationCount(owner), 7);
      assert.equal((await setNotificationRead(owner, bell.notifications[0].id, true)).unreadCount, 6);
    });

    await t.test("bell results stay bounded as another inbox and the learner's own history grow", async t => {
      const owner = "growth-owner", other = "growth-other";
      const instant = new Date();
      const recent = new Date(instant.getTime() - 60_000).toISOString();
      const earlier = new Date(instant.getTime() - 86_400_000).toISOString();
      const notices = (userId: string, createdAt: string, count: number) => Array.from({ length: count }, (_, i) => ({
        ...first, userId, createdAt, eventKey: userId + "-" + createdAt + "-" + i,
        id: `notification_${Date.parse(createdAt)}_${i.toString(16).padStart(8, "0")}`,
        readAt: createdAt === earlier && i % 2 === 0 ? recent : null,
      }));
      const head = notices(owner, recent, 8);
      await editProductData(data => {
        for (const id of [owner, other]) data.users.push({ ...learner, id, email: id + "@example.test" });
        data.notifications.push(...head);
      });

      // Count all decoded PG results, including arrays inside one row, before JS can trim them.
      // This measures returned data, not the server-side work needed for exact counts.
      const bell = async () => {
        const pool = getPool(), execute = pool.query;
        let bytes = 0;
        Object.assign(pool, { async query(...args: unknown[]) {
          const result = await Reflect.apply(execute, this, args);
          bytes += Buffer.byteLength(JSON.stringify(result.rows));
          return result;
        } });
        try {
          const page = await listLearnerNotifications(owner, { now: instant, limit: 5 });
          assert.ok(bytes > 0, "missing PG observation");
          t.diagnostic(`bell: total=${page.total} unread=${page.unreadCount} decoded bytes=${bytes}`);
          return { page, bytes };
        } finally {
          pool.query = execute;
        }
      };
      const baseline = await bell();
      assert.deepEqual(baseline.page.items.map(item => item.id), head.toReversed().slice(0, 5).map(item => item.id));
      assert.ok(baseline.page.nextCursor);
      assert.equal(baseline.page.total, 8);
      assert.equal(baseline.page.unreadCount, 8);
      await editProductData(data => { data.notifications.push(...notices(other, instant.toISOString(), 100)); });
      const foreign = await bell();
      assert.deepEqual(foreign.page, baseline.page);
      await editProductData(data => { data.notifications.push(...notices(owner, earlier, 100)); });
      const personal = await bell();
      assert.deepEqual(personal.page, { ...baseline.page, total: 108, unreadCount: 58 });
      // Allow count digits and small metadata changes, not a growing list of IDs or payloads.
      for (const sample of [foreign, personal]) {
        assert.ok(sample.bytes <= baseline.bytes + 256, `bell data grew from ${baseline.bytes} to ${sample.bytes} bytes`);
      }
    });

    await t.test("authoritative documents win over stale rows and retain both changes after reload", async () => {
      const previous = await readProductData();
      const replacement = [{ ...first, id: "replacement" }];
      await query(`INSERT INTO orm_rows(table_name,id,payload) VALUES
        ('doc:notifications','notifications',$1::jsonb),('doc:notificationLog','notificationLog',$2::jsonb)`,
      [JSON.stringify(replacement), JSON.stringify(previous.notificationLog)]);
      await assert.rejects(mark("first", false), /not found/i);
      const result = await mark("replacement", true);
      assert.ok(result.notification.readAt);
      const after = await readProductData();
      assert.deepEqual(after.notifications, [result.notification]);
      assert.equal(after.notificationLog?.[0].notificationId, "replacement");
      assert.deepEqual(after.notificationLog?.slice(1), previous.notificationLog);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
