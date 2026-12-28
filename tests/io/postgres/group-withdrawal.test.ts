import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createStudyGroupService } from "@/modules/group-study/service";
import { seedGroupAndSession, studyGroupRepository } from "./harness";
import { editProductData, readPersistedProductSnapshot } from "@/repositories/productRepository";
import { exportProductSnapshot } from "@/repositories/productSnapshotBackup";
import { listStudyGroupReminders, withdrawStudyGroupReminders } from "@/services/productStore";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("leaving or cancelling withdraws only owned generations and keeps the move ledger atomic", async t => {
  const original = { ...process.env };
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "group_withdraw_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  try {
    await admin.query("CREATE SCHEMA " + schema);
    const scoped = new URL(db);
    scoped.searchParams.set("options", "-c search_path=" + schema);
    Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
    await ensureSchema();
    const createdAt = new Date().toISOString();
    const move = { id: "m1", movedAt: createdAt, startsAt: new Date(Date.now() + 600_000).toISOString() };
    const card = { userId: "reader", title: "Live Session reminder", body: "demo", sessionId: "a", readAt: null, createdAt };
    const input = { userId: "reader", sessionIds: ["a", "a", "b"], planGenerations: { a: 1 } };
    const withdraw = () => withdrawStudyGroupReminders(input);
    const state = readPersistedProductSnapshot;
    const revision = async () => (await query("SELECT xmin::text AS rev FROM app_files WHERE path='learning_guide/product.json'")).rows[0].rev;
    const visible = async () => (await listStudyGroupReminders("reader", () => true)).map(n => n.body);
    const seed = async () => editProductData(d => {
      d.studyGroupMoves = { a: move, b: move, c: move, expired: { ...move, startsAt: "2000-01-01T00:00:00Z" } };
      d.notifications = [
        { ...card, id: "old", title: "直播课提醒" },
        { ...card, id: "moved", title: "custom", templateId: "LIVE_SESSION_RESCHEDULED", planGeneration: 1 },
        { ...card, id: "second", title: "直播课时间已更改", sessionId: "b" },
        { ...card, id: "new", planGeneration: 2, body: "current", createdAt: "2025-01-01T00:00:00Z" },
        { ...card, id: "newB", planGeneration: 1, sessionId: "b", body: "other plan" },
        { ...card, id: "host", userId: "host" },
        { ...card, id: "unlinked", sessionId: undefined },
        { ...card, id: "other", sessionId: "c" },
        { ...card, id: "booked", title: "Booked", templateId: "LIVE_SESSION_BOOKED" },
        { ...card, id: "cancelled", title: "Cancelled", templateId: "LIVE_SESSION_CANCELLED" },
      ];
    });

    await query(`CREATE FUNCTION fail_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`);
    await t.test("a failed store cannot acknowledge a partial withdrawal", async () => {
      await seed();
      const before = await state();
      await query(`CREATE TRIGGER fail_notice BEFORE DELETE OR UPDATE ON orm_rows FOR EACH ROW
          WHEN (OLD.table_name='notifications' AND OLD.id='second') EXECUTE FUNCTION fail_cleanup()`);
      try { await assert.rejects(withdraw, /synthetic failure/); }
      finally { await query("DROP TRIGGER fail_notice ON orm_rows"); }
      assert.deepEqual(await state(), before);
    });
    await t.test("multi-session replay keeps newer plans and does not rewrite the product file", async () => {
      await seed();
      const before = await state();
      const rev = await revision();
      assert.deepEqual((await Promise.all([withdraw(), withdraw()])).sort(), [0, 3]);
      const after = await state();
      assert.deepEqual(after.notifications, before.notifications.slice(3));
      assert.deepEqual(after.notificationLog, before.notificationLog);
      assert.deepEqual(after.studyGroupMoves, {
        a: { ...move, withdrawnFor: ["reader"] }, b: { ...move, withdrawnFor: ["reader"] }, c: move,
      });
      assert.ok((await visible()).includes("current"));
      assert.deepEqual(await exportProductSnapshot(), after);
      assert.equal(await revision(), rev, "unrelated product state must not be rewritten");
      await editProductData(d => { d.studyGroupMoves!.c.id = "updated"; });
      const compacted = await state();
      assert.deepEqual(compacted.notifications, after.notifications);
      assert.deepEqual(compacted.studyGroupMoves!.a, after.studyGroupMoves!.a);
      assert.equal(compacted.studyGroupMoves!.c.id, "updated");
    });
    await t.test("a move without a card retains all concurrent withdrawals", async () => {
      await seed();
      const rev = await revision();
      const actions = ["first", "second", "first"].map(userId => withdrawStudyGroupReminders({ sessionIds: ["c"], userId }));
      assert.deepEqual(await Promise.all(actions), [0, 0, 0]);
      assert.deepEqual((await state()).studyGroupMoves!.c.withdrawnFor?.sort(), ["first", "second"]);
      assert.equal(await revision(), rev);
    });
    await t.test("uncertified snapshots preserve the operation, then normal reads agree", async () => {
      await seed();
      await query("UPDATE product_row_state SET notice_rows=false");
      assert.equal(await withdraw(), 3);
      assert.deepEqual((await state()).studyGroupMoves!.a.withdrawnFor, ["reader"]);
      assert.equal(await withdraw(), 0);
      assert.ok((await visible()).includes("current"));
    });
    for (const action of ["cancel", "leave"]) for (const covered of [true, false]) {
      await t.test(`${action} and its reminder commit or roll back together (covered=${covered})`, async () => {
        const sessionId = action + String(covered);
        const groupId = "g-" + sessionId;
        const userId = "reader";
        const repo = studyGroupRepository();
        await seedGroupAndSession(repo, { sessionId, status: "scheduled", maxParticipants: 5 });
        await repo.update(store => {
          store.memberships.push({ id: "member-" + sessionId, groupId, userId, role: "member", joinedAt: createdAt, leftAt: null });
          store.intents.push({ id: "plan-" + sessionId, sessionId, userId, plannedAt: createdAt, cancelledAt: null, planGeneration: 2 });
        });
        await editProductData(data => {
          data.studyGroupMoves = { [sessionId]: move };
          data.notifications = [{ ...card, id: "atomic", sessionId, planGeneration: 2 }];
        });
        const app = createStudyGroupService({
          repository: repo, now: () => new Date(), courseSummary: async () => null,
          accessibleCourses: async () => [], hasCourseAccess: async () => false, userProfile: async () => null,
          notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
          liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
          withdrawReminders: async input => { await withdrawStudyGroupReminders(input); },
        });
        const submit = () => action === "leave" ? app.leaveGroup({ groupId, actorUserId: userId })
          : app.cancelAttendance({ sessionId, actorUserId: userId });
        if (!covered) await query("UPDATE product_row_state SET notice_rows=false");
        const before = await state();
        const beforeGroup = await repo.read({ group: groupId });
        await query(`CREATE TRIGGER reject_cleanup BEFORE DELETE OR UPDATE ON orm_rows FOR EACH ROW
          WHEN (OLD.table_name='notifications' AND OLD.id='atomic') EXECUTE FUNCTION fail_cleanup()`);
        try { await assert.rejects(submit, /synthetic failure/); }
        finally { await query("DROP TRIGGER reject_cleanup ON orm_rows"); }
        assert.deepEqual(await repo.read({ group: groupId }), beforeGroup);
        assert.deepEqual(await state(), before);
        await submit();
        await submit();
        const done = await repo.read({ group: groupId });
        assert.ok(done.intents.find(i => i.userId === userId)?.cancelledAt);
        assert.equal(Boolean(done.memberships.find(m => m.userId === userId)?.leftAt), action === "leave");
        const after = await state();
        assert.deepEqual(after.notifications, []);
        assert.deepEqual(after.studyGroupMoves?.[sessionId].withdrawnFor, [userId]);
        assert.deepEqual(after.notificationLog, before.notificationLog);
      });
    }
    await t.test("authoritative notice documents agree with the acknowledged result after reload", async () => {
      await seed();
      const replacement = [{ ...card, id: "doc-old" }, { ...card, id: "doc-keep", planGeneration: 2 }];
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:notifications','notifications',$1::jsonb)", [JSON.stringify(replacement)]);
      assert.equal(await withdraw(), 1);
      assert.deepEqual((await state()).notifications, [replacement[1]]);
      assert.equal(await withdraw(), 0);
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
