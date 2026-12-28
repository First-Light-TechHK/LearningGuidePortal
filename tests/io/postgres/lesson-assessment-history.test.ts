import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import type { SavedAssessment } from "@/contracts/lesson-assessment";
import type { InternalRecord } from "@/repositories/lessonAssessmentRepository";

test("PostgreSQL keeps historical and multilingual application questions independent", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db, "A disposable PostgreSQL database is required");
  const schema = "assessment_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: process.env.DATABASE_SSL === "0" ? undefined : false });
  await client.connect();
  try {
    await client.query("CREATE SCHEMA " + schema);
    const scoped = new URL(db);
    scoped.searchParams.set("options", "-c search_path=" + schema);
    Object.assign(process.env, {
      DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres"
    });
    const repository = await import("@/repositories/lessonAssessmentRepository");
    const { getPool } = await import("@/services/persistence/db");
    try {
      const user = "user", course = "course", lesson = "lesson";
      const make = (answer: string, version: number, contentLanguage?: string, applicationQuestionId?: string): SavedAssessment => ({
        lessonId: lesson, kind: "application", version,
        ...(contentLanguage ? { contentLanguage } : {}),
        ...(applicationQuestionId ? { applicationQuestionId } : {}),
        attempt: { kind: "application", phase: "answer", answer },
        completedAt: null, updatedAt: "2026-12-16T00:00:00.000Z"
      });
      const legacy = make("old English", 1);
      // The tutor reads the internal record, including teaching data, by the same key.
      const english = { ...make("English Q2", 1, "en-GB", "second"), teaching: { marker: "en" } } as InternalRecord;
      const chinese = { ...make("中文第二题", 1, "zh-CN", "second"), teaching: { marker: "zh" } } as InternalRecord;
      const chineseFirst = make("中文第一题", 1, "zh-CN");
      const save = (record: SavedAssessment, expected: number, event = randomUUID(), hash = createHash("sha256").update(event).digest("hex")) =>
        repository.saveLessonAssessment(user, course, lesson, "application", expected, event, hash, record);
      await save(legacy, 0);
      const englishEvent = randomUUID();
      await Promise.all([
        save(english, 0, englishEvent, "e".repeat(64)),
        save(chinese, 0),
        save(chineseFirst, 0)
      ]);
      const records = await repository.listLessonAssessments(user, course);
      assert.equal(records.length, 4);
      const select = (contentLanguage: string, questionId: string) =>
        repository.listLessonAssessments(user, course, { lessonId: lesson, kind: "application", contentLanguage, questionId, includeLegacy: true });
      assert.deepEqual(await select("en-GB", "legacy"), [legacy]);
      assert.deepEqual(await select("en-GB", "second"), [make("English Q2", 1, "en-GB", "second")]);
      assert.deepEqual(await select("en-GB", "unknown"), []);
      assert.deepEqual(await select("zh-CN", "second"), [make("中文第二题", 1, "zh-CN", "second")]);
      assert.deepEqual(new Set(await select("zh-CN", "legacy")), new Set([legacy, chineseFirst]));
      assert.deepEqual((await repository.readTutorSession(user, course, lesson))?.attempt, legacy.attempt);
      assert.deepEqual((await repository.readTutorSession(user, course, lesson, "zh-CN"))?.attempt, chineseFirst.attempt);
      assert.deepEqual((await repository.readTutorSession(user, course, lesson, "en-GB", "second"))?.teaching, { marker: "en" });
      assert.deepEqual((await repository.readTutorSession(user, course, lesson, "zh-CN", "second"))?.teaching, { marker: "zh" });
      assert.equal(await repository.readTutorSession("other", course, lesson, "en-GB", "second"), undefined);
      assert.equal(await repository.readTutorSession(user, course, lesson, "en-GB", "missing"), undefined);
      assert.deepEqual((await repository.readTutorSession(user, course, lesson, undefined, "legacy"))?.attempt, legacy.attempt);
      const tutorKey = JSON.stringify(["application-tutor", lesson, "evaluation"]);
      const tutor = { ...make("", 1), lessonId: tutorKey, tutorSession: { turns: [], seen: [], events: [] } };
      await repository.saveLessonAssessment(user, course, tutorKey, "application", 0, randomUUID(), "a".repeat(64), tutor);
      const tutorRead = await repository.readTutorSession(user, course, tutorKey);
      assert.ok(tutorRead && "tutorSession" in tutorRead);
      assert.equal((await repository.listLessonAssessments(user, course)).length, 4);

      assert.deepEqual(await save(english, 0, englishEvent, "e".repeat(64)), english);
      await assert.rejects(save(english, 0, englishEvent, "c".repeat(64)), { code: "ASSESSMENT_CONFLICT", status: 409 });
      const race = await Promise.allSettled([
        save(make("winner A", 2, "en-GB", "second"), 1),
        save(make("winner B", 2, "en-GB", "second"), 1)
      ]);
      assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
      const rejected = race.find(result => result.status === "rejected");
      assert.ok(rejected?.status === "rejected");
      assert.equal(rejected.reason.code, "ASSESSMENT_CONFLICT");
      assert.deepEqual((await repository.readTutorSession(user, course, lesson))?.attempt, legacy.attempt);
      assert.deepEqual((await repository.readTutorSession(user, course, lesson, "zh-CN", "second"))?.attempt, chinese.attempt);
      const keys = await client.query("SELECT lesson_id FROM " + schema + ".lesson_assessments ORDER BY lesson_id");
      assert.deepEqual(new Set(keys.rows.map(row => row.lesson_id)), new Set([
        lesson, tutorKey, JSON.stringify([lesson, "zh-CN"]),
        JSON.stringify([lesson, "en-GB", "second"]), JSON.stringify([lesson, "zh-CN", "second"])
      ]));
    } finally { await getPool().end(); }
  } finally {
    await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await client.end();
  }
});
