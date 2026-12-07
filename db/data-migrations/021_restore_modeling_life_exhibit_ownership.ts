import { isDeepStrictEqual } from "node:util";
import type { LessonContent, LessonNode } from "../../contracts/lesson-content";
import type { MigrationOrm } from "../../services/migrationOrm";
import type { ProductCourse } from "../../services/productStore";
import { modelingLifeCourse } from "./008_upgrade_modeling_life";
import type { DataChange, DataMigrationContext } from "./types";

export const id = "021_restore_modeling_life_exhibit_ownership";
export const description = "Remove unchanged Lesson 1 exhibit copies from the legacy Modeling Life Lesson 2.";
export const touches = ["courses"] as const;

// These are the two insertion points used by 019. A moved card is an edit.
const placements = [
  { number: 1, anchor: "T: Well let's work on that a little bit. 2m is of course, by definition, N plus P." },
  { number: 2, anchor: "S: So stability changes as A moves past K then." },
];

function removeCopy(point: LessonContent, expected: LessonNode) {
  const matches = point.nodes.filter(node => node.id === expected.id);
  if (matches.length !== 1 || !isDeepStrictEqual(matches[0], expected)) return false;
  point.nodes = point.nodes.filter(node => node.id !== expected.id);
  point.exhibitMode = "authored"; // An empty authored list must never fall back to demo exhibits.
  return true;
}

export function apply(orm: MigrationOrm, ctx: DataMigrationContext): DataChange[] {
  const courses = orm.table<ProductCourse>("courses");
  const [course, ...duplicates] = courses.find(item => item.id === "modeling-life");
  if (!course || duplicates.length || course.slug !== "modeling-life" || course.origin || course.adminCourseId) {
    return [{ action: "skip", kind: "course", id: "modeling-life", reason: "not-unique-legacy-course" }];
  }
  const sections = structuredClone(course.sections);
  const targets = sections.flatMap(section => section.lessons).filter(lesson => lesson.id === "modeling-life-lesson-2");
  if (targets.length !== 1) return [{ action: "skip", kind: "course", id: course.id, reason: "missing-or-ambiguous-lesson" }];

  // Compare with the shipped seed. A later edit to Lesson 1 must not redefine a copy.
  const [first, second] = modelingLifeCourse(ctx.now).sections[0].lessons;
  const originals = first.contents!.find(point => point.id === "modeling-life-l1-video-1")!.nodes;
  const originalVideo = second.contents!.find(point => point.id === "modeling-life-l2-video-1")!;
  const lesson = targets[0], contents = lesson.contents || [];
  const videos = contents.filter(point => point.id === originalVideo.id);
  const exhibits = lesson.exploration?.exhibits || [];
  let removed = 0;
  for (const { number, anchor } of placements) {
    const source = originals.find(node => node.id === `modeling-life-l1-exhibit-${number}`)!;
    if (videos.length === 1 && videos[0].type === "video" && videos[0].url === originalVideo.url &&
        removeCopy(videos[0], { ...source, id: `modeling-life-l2-exhibit-${number}` })) removed++;

    const texts = contents.filter(point => point.id === `modeling-life-l2-text-${number}`);
    const textId = `modeling-life-l2-text-exhibit-${number}`;
    const marker = `<div data-exhibit-card="${textId}"></div>`;
    const html = texts[0]?.html || "";
    if (texts.length === 1 && texts[0].type === "text" && html.includes(marker + "<p>" + anchor) &&
        html.indexOf(textId) === html.lastIndexOf(textId) && removeCopy(texts[0], { ...source, id: textId, triggerTime: 0 })) {
      texts[0].html = html.replace(marker, "");
      removed++;
    }

    const node = { ...source, id: `modeling-life-exhibit-2-${number}` };
    const matches = exhibits.filter(entry => entry.node.id === node.id);
    if (matches.length === 1 && isDeepStrictEqual(matches[0], { node, lessonNumber: "02", thumbnail: source.thumbnail || source.url })) {
      exhibits.splice(exhibits.indexOf(matches[0]), 1);
      removed++;
    }
  }
  if (!removed) return [{ action: "skip", kind: "lesson", id: lesson.id, reason: "no-unchanged-copies" }];
  courses.update(course.id, { sections, updatedAt: new Date(Math.max(Date.parse(ctx.now), Date.parse(course.updatedAt) + 1)).toISOString() });
  return [{ action: "update", kind: "lesson", id: lesson.id, reason: `removed-copies:${removed}` }];
}
