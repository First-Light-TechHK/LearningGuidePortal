import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import type { CoursewareReference, CoursewareState } from "@/contracts/courseware";
import type { ProductConversation } from "@/contracts/product";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import {
  getConversation, saveConversation, saveCoursewareState, saveTutorReplyIfUnchanged, trimLastTutorTurn
} from "@/services/productStore";

test("saved tutor cards survive overlapping edits and cannot return after undo", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db, "A disposable PostgreSQL database is required");
  const schema = "cards_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const original = { ...process.env };
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  try {
    await ensureSchema();
    const reference: CoursewareReference = {
      id: "g", releaseId: "release", versionId: "v1", coursewareId: "scale", label: "Scale",
      scope: "lesson", recommend: true, guide: "Move the slider", inputs: { x: 1 },
      manifest: {
        protocol: 1, entry: "index.html", title: "Scale", teachingNotes: "Read the dial",
        inputs: { x: { type: "number", label: "Position", meaning: "Reading" } }, outputs: {}, actions: {}
      }
    };
    const state = (x: number): CoursewareState => ({ inputs: { x }, outputs: {}, actions: [] });
    const turn = (instanceId: string, createdAt: string): ProductConversation["messages"] => [
      { role: "user", createdAt, content: "Explain " + instanceId },
      { role: "assistant", createdAt, content: "Try it", courseware: { instanceId, reference, initialInputs: { x: 1 } } }
    ];
    const at = "2026-01-01T00:00:00Z", last = "2026-01-01T00:01:00Z";
    const conversation: ProductConversation = {
      id: "chat", userId: "learner", courseId: "course", lessonId: "lesson", mode: "lecture", updatedAt: last,
      messages: [...turn("first", at), ...turn("second", last)]
    };
    await saveConversation(conversation);
    const read = () => getConversation("learner", "chat", "course", "lesson", "socratic");
    const save = (id: string, x: number) => saveCoursewareState("learner", "course", "lesson", "chat", id, state(x));
    assert.deepEqual(await Promise.all([save("first", 2), save("second", 3)]), [true, true]);
    const before = await read();
    assert.deepEqual(before.coursewareStates, { first: state(2), second: state(3) });
    assert.equal(await saveCoursewareState("other", "course", "lesson", "chat", "first", state(8)), false);
    assert.equal(await saveCoursewareState("learner", "other", "lesson", "chat", "first", state(8)), false);
    assert.deepEqual((await read()).coursewareStates, before.coursewareStates);

    const reply = (snapshot: ProductConversation) => saveTutorReplyIfUnchanged(
      { ...snapshot, messages: [...snapshot.messages, ...turn("third", "2026-01-01T00:02:00Z")] }, snapshot.messages, true
    );
    assert.ok(await trimLastTutorTurn("learner", "chat", "course", "lesson", last));
    assert.equal(await reply(before), false);
    assert.equal(await save("second", 9), false);
    const trimmed = await read();
    assert.deepEqual(trimmed.messages, before.messages.slice(0, 2));
    assert.deepEqual(trimmed.coursewareStates, { first: state(2) });
    assert.equal(await save("first", 4), true);
    assert.equal(await reply(trimmed), true);
    assert.equal(await reply(trimmed), false);
    const final = await read();
    assert.deepEqual(final.coursewareStates, { first: state(4) });
    assert.deepEqual(final.messages, [...trimmed.messages, ...turn("third", "2026-01-01T00:02:00Z")]);
  } finally {
    await getPool().end();
    process.env = original;
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
