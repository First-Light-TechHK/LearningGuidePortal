import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { CoursewareReference } from "../../contracts/courseware";
import { publishedCourseware, tutorCoursewareContext } from "../../services/courseware";

test("the shared published-courseware reader rejects corrupt lists and recovers without losing a valid sibling", async t => {
  const env = process.env;
  process.env = { ...env, TUTOR_FEEDBACK_BACKOFFICE_URL: "http://admin.test", KS_TUTOR_BASE_URL: "http://agent.test",
    KS_TUTOR_API_KEY: "synthetic-service" };
  t.after(() => { process.env = env; });

  const html = await readFile(new URL("../fixtures/courseware/slider.html", import.meta.url), "utf8");
  const manifest = JSON.parse(html.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1]) as CoursewareReference["manifest"];
  const healthy = {
    id: "lesson-reference", releaseId: "original-release", versionId: "version-one", coursewareId: "slider",
    scope: "lesson", position: "before", label: "V1", recommend: true, guide: "Observe the change",
    inputs: { initialSharks: 30 }, manifest,
  } satisfies CoursewareReference;
  const legacy = { ...healthy, id: "static-card", guide: null, recommend: false, inputs: {},
    manifest: { ...manifest, protocol: 0, inputs: {}, outputs: {}, actions: {} } };
  let response: () => Response = () => Response.json({ data: [] });
  const fetch = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "http://admin.test/api/portal/v1/courseware/course-slug/lesson");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("X-API-Key"), "synthetic-service");
    return response();
  });
  const read = () => publishedCourseware("course-slug", "lesson");

  const corruptReference = { ...healthy, id: "broken-reference", manifest: { ...manifest, inputs: { initialSharks: null } } };
  const invalidEntry = { ...healthy, id: "broken-file", manifest: { ...manifest, entry: "" } };
  const outOfRange = { ...healthy, id: "broken-value", inputs: { initialSharks: 101 } };

  await t.test("an actual empty list is valid, while unavailable, broken JSON and malformed envelopes fail", async () => {
    assert.deepEqual(await read(), []);
    response = () => new Response(null, { status: 404 });
    await assert.rejects(read);
    response = () => new Response("{broken", { headers: { "Content-Type": "application/json" } });
    await assert.rejects(read);
    response = () => Response.json({ data: { id: healthy.id } });
    await assert.rejects(read);
  });
  await t.test("corrupt references are never returned and a nonempty wholly corrupt list is unavailable", async () => {
    response = () => Response.json({ data: [null, corruptReference, invalidEntry, outOfRange] });
    await assert.rejects(read);
  });
  await t.test("mixed and repaired responses retain original IDs, fallback guide and safe Tutor candidates", async () => {
    response = () => Response.json({ data: [null, invalidEntry, corruptReference, healthy, legacy, outOfRange] });
    const items = await read();
    assert.deepEqual(items, [healthy, { ...legacy, guide: "" }]);
    const context = JSON.parse(tutorCoursewareContext(items.filter(item => item.recommend), null)!);
    assert.deepEqual(context.candidates.map((item: { referenceId: string }) => item.referenceId), [healthy.id]);

    response = () => Response.json({ data: [{ ...corruptReference, manifest }] });
    assert.deepEqual((await read()).map(item => item.id), [corruptReference.id]);
    assert.equal(fetch.mock.callCount(), 7);
  });
});
