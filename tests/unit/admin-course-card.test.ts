import assert from "node:assert/strict";
import { test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CatalogueCourseCard } from "../../components/portal/CatalogueCourseCard";
import { toProductCourseSummary } from "../../lib/adminCourseAdapter";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("a mirrored catalogue card uses list-summary lesson count and duration before detail is fetched", () => {
  const course = toProductCourseSummary({
    id: "admin-course-1",
    slug: "european-civilisation",
    title: "European Civilisation 1648 - 1945",
    category: "European Humanities",
    lessonCount: 24,
    totalDurationSeconds: 72_000,
  }, "2026-11-25T00:00:00.000Z");

  const markup = renderToStaticMarkup(createElement(CatalogueCourseCard, {
    course,
    category: "European Humanities",
    locale: "en-GB",
  }));

  assert.match(markup, /24 lessons · 20h 0m/);
});

test("catalogue and homepage cards localize zero, one and two lessons", () => {
  const en = ["0 lessons", "1 lesson", "2 lessons"];
  const zh = ["0 个课程内容", "1 个课程内容", "2 个课程内容"];
  for (const [locale, labels] of [["en-GB", en], ["zh-CN", zh]] as const) {
    for (const [lessonCount, label] of labels.entries()) {
      const course = toProductCourseSummary({
        id: "course",
        slug: "course",
        title: "Course",
        lessonCount,
      }, "2026-11-25T00:00:00.000Z");
      for (const variant of ["catalogue", "home"] as const) {
        const html = renderToStaticMarkup(createElement(CatalogueCourseCard, { course, category: "Science", locale, variant }));
        assert.ok(html.includes(`${label} · `), `Expected ${variant} course card to show ${label}`);
      }
    }
  }
});
