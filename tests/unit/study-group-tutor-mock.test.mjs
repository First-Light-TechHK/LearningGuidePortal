import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { getTutorAvailability, tutorCourseRef } from "../../services/ksTutorClient.ts";

test("room Tutor fixture resolves only configured legacy courses through the Portal contract", async t => {
  for (const name of ["STUDYGROUP_TUTOR_MOCK_KS_COURSES", "KS_TUTOR_BASE_URL", "KS_TUTOR_API_KEY"]) {
    const original = process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  process.env.STUDYGROUP_TUTOR_MOCK_KS_COURSES = "epicureanism,stoicism";
  const { server } = await import("../../scripts/studygroup-tutor-mock.mjs");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.KS_TUTOR_BASE_URL = base;
  delete process.env.KS_TUTOR_API_KEY;

  const list = async query => {
    const reply = await fetch(base + "/api/user/ai-tutors?" + query);
    assert.equal(reply.status, 200);
    return (await reply.json()).data;
  };
  assert.deepEqual((await list("")).map(item => item.externalId), ["epicureanism", "stoicism"]);
  for (const slug of ["epicureanism", "stoicism"]) {
    const courseRef = tutorCourseRef({ slug });
    assert.deepEqual(await list("source=legacy&courseKey=" + slug), [
      { externalId: slug, courseRef, online: true, available: true },
    ]);
    assert.equal((await getTutorAvailability(courseRef)).online, true);
  }
  for (const invalid of [
    "source=legacy", "courseKey=stoicism", "source=legacy&courseKey=",
    "source=commerce&courseKey=stoicism", "source=legacy&courseKey=unknown",
    "source=legacy&courseKey=stoicism&knowledgeCourseId=other",
    "source=legacy&courseKey=stoicism&courseKey=unknown",
  ]) {
    assert.deepEqual(await list(invalid), [], invalid);
  }
  const offline = await fetch(base + "/__control/ks-online", { method: "POST", body: JSON.stringify({ online: false }) });
  assert.equal(offline.status, 200);
  assert.equal((await getTutorAvailability(tutorCourseRef({ slug: "stoicism" }))).reason, "not-online");
});
