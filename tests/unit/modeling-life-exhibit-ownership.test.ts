import assert from "node:assert/strict";
import { test } from "node:test";
import { dataMigrations } from "../../db/data-migrations";
import { modelingLifeCourse } from "../../db/data-migrations/008_upgrade_modeling_life";
import * as copy from "../../db/data-migrations/019_add_modeling_life_lesson2_exhibits";
import * as correction from "../../db/data-migrations/021_restore_modeling_life_exhibit_ownership";
import { courseExploration } from "../../lib/lessonResources";
import { videoExhibitNodes } from "../../lib/videoExhibitSamples";
import { applyOrmMigrationsWithPlan, createMemoryOrm } from "../../services/dataMigrations";
import type { ProductCourse } from "../../services/productStore";
import { buildTextLessonPreview } from "../../services/textLessonPreview";

const ctx = { now: "2026-12-07T07:00:00.000Z", store: "memory" as const, dryRun: true };

function copiedCourse() {
  const orm = createMemoryOrm({ tables: { courses: [modelingLifeCourse(ctx.now)] } });
  copy.apply(orm, ctx);
  return orm.table<ProductCourse>("courses").findById("modeling-life")!;
}

test("the correction removes only the copied cards, timed images and Exploration entries, once", async () => {
  const course = copiedCourse();
  const studyRecords = [{ id: "saved-position", courseId: course.id, seconds: 90 }];
  const orders = [{ id: "original-order", courseId: course.id }];
  const orm = createMemoryOrm({ tables: { courses: [course], studyRecords, orders } });
  const history = [orm.snapshot("studyRecords"), orm.snapshot("orders")];
  assert.equal(courseExploration(course)!.exhibits.length, 4);
  const { report, plan } = await applyOrmMigrationsWithPlan(orm, [correction], ctx);
  const saved = orm.table<ProductCourse>("courses").findById(course.id)!;
  const lesson = saved.sections[0].lessons[1];
  assert.deepEqual(saved.sections, modelingLifeCourse(ctx.now).sections);
  assert.equal(plan.objects.length, 0);
  assert.deepEqual(report.applied, [correction.id]);
  assert.deepEqual([orm.snapshot("studyRecords"), orm.snapshot("orders")], history);
  const view = buildTextLessonPreview(lesson, course.id, true, saved);
  assert.equal(view.contents.length, 4);
  for (const point of view.contents) {
    assert.equal(point.exhibitMode, "authored");
    assert.doesNotMatch(point.html ?? "", /data-exhibit-card/);
    if (point.type === "video") assert.deepEqual(videoExhibitNodes(point, "en-GB"), []);
  }
  assert.deepEqual(courseExploration(saved)!.exhibits.map(item => item.lessonNumber), ["01", "01"]);
  const snapshot = orm.snapshot("courses");
  assert.deepEqual((await applyOrmMigrationsWithPlan(orm, [correction], ctx)).report.applied, []);
  assert.equal((await correction.apply(orm, ctx))[0].action, "skip");
  assert.equal(orm.snapshot("courses"), snapshot);
});

test("manual edits are preserved independently across video, text and Exploration", async () => {
  const course = copiedCourse();
  const [first, second] = course.sections[0].lessons;
  const [text1, text2, video] = second.contents!;
  first.contents!.find(item => item.type === "video")!.nodes[0].title = "First lesson edit";
  video.nodes[0].triggerTime = 40;
  video.nodes.push({ ...video.nodes[1], id: "authored-extra" });
  text1.html += "<p>New paragraph</p>";
  text2.nodes[0].url = "/api/course-media/modeling-life/99999999-2222-4999-9999-999999999999";
  second.exploration!.exhibits[1].thumbnail = "/portal/custom.png";
  const expected = structuredClone(second);
  expected.contents![0].html = modelingLifeCourse(ctx.now).sections[0].lessons[1].contents![0].html + "<p>New paragraph</p>";
  expected.contents![0].nodes = [];
  expected.contents![2].nodes.splice(1, 1);
  expected.exploration!.exhibits.shift();
  const orm = createMemoryOrm({ tables: { courses: [course] } });
  await applyOrmMigrationsWithPlan(orm, [correction], ctx);
  const saved = orm.table<ProductCourse>("courses").findById(course.id)!;
  assert.deepEqual(saved.sections[0].lessons, [first, expected]);
});

test("a moved text marker and a replaced video keep their own exhibits", async () => {
  const course = copiedCourse();
  const [text1, , video] = course.sections[0].lessons[1].contents!;
  const marker = '<div data-exhibit-card="modeling-life-l2-text-exhibit-1"></div>';
  text1.html = marker + text1.html!.replace(marker, "");
  video.url = "/api/course-media/modeling-life/99999999-2222-4999-9999-999999999999";
  const orm = createMemoryOrm({ tables: { courses: [course] } });
  await applyOrmMigrationsWithPlan(orm, [correction], ctx);
  const [savedText, , savedVideo] = orm.table<ProductCourse>("courses").findById(course.id)!.sections[0].lessons[1].contents!;
  assert.deepEqual(savedText, text1);
  assert.deepEqual(savedVideo, video);
});

test("same-titled courses, Admin mirrors and ambiguous targets are untouched", async () => {
  for (const change of ["other-id", "mirror", "duplicate-lesson", "missing-lesson"]) {
    const course = copiedCourse();
    if (change === "other-id") course.id = "modeling-life-copy";
    if (change === "mirror") course.origin = "admin";
    if (change === "duplicate-lesson") course.sections[0].lessons.push(structuredClone(course.sections[0].lessons[1]));
    if (change === "missing-lesson") course.sections[0].lessons.pop();
    const orm = createMemoryOrm({ tables: { courses: [course] } });
    const before = orm.snapshot("courses");
    const { report } = await applyOrmMigrationsWithPlan(orm, [correction], ctx);
    assert.deepEqual(report.skipped, [correction.id]);
    assert.equal(orm.snapshot("courses"), before);
  }
});

test("a restart cannot reinsert copies even when the older 019 ledger entry is missing", async () => {
  const upgrades = dataMigrations.filter(item => item.id === copy.id || item.id === correction.id);
  const upgraded = createMemoryOrm({ tables: { courses: [copiedCourse()], _data_migrations: [{ id: copy.id }] } });
  const { report } = await applyOrmMigrationsWithPlan(upgraded, upgrades, ctx);
  assert.deepEqual(report.applied, [correction.id]);
  const snapshot = upgraded.snapshot("courses");
  for (const ledger of [[copy.id, correction.id], [correction.id], []]) {
    const reloaded = createMemoryOrm({ tables: {
      courses: JSON.parse(snapshot).table, _data_migrations: ledger.map(id => ({ id })),
    } });
    const result = await applyOrmMigrationsWithPlan(reloaded, upgrades, ctx);
    assert.deepEqual(result.report.applied, []);
    assert.equal(reloaded.snapshot("courses"), snapshot);
  }
});
