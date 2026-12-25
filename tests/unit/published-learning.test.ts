import { courseExploration } from "../../lib/lessonResources";
import { excerptNodes } from "../../services/textExcerptNodes";
import { localizedCourseCopy } from "../../lib/courseTitles";
import {
  deliveryIssue,
  LESSON_CONTENT_LIMITS,
} from "../../contracts/lesson-delivery";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sanitiseLessonContents,
  sanitiseRichHtml,
  validateLessonContents,
} from "../../services/lessonContent";
import { lessonLanguageHref } from "../../lib/lessonLanguageNavigation";
import {
  lessonForLanguage,
  toProductCourseDetail,
} from "../../lib/adminCourseAdapter";

const id = "00000000-0000-4000-9000-000000000001";
const mirror = { origin: "admin", adminCourseId: id };
const video = {
  id: "seg",
  type: "video",
  title: "Intro",
  mode: "lecture",
  nodes: [],
  url: "/api/admin-course-media/" + id + "/assets/test",
};
const article = {
  id: "article",
  title: "Text",
  type: "text",
  mode: "lecture",
  nodes: [],
  html: "<p>Good</p>",
};

test("Word text larger than the former 200k limit is readable", () => {
  const html = "<p>" + "字".repeat(250000) + "</p>";
  const rows = sanitiseLessonContents(
    [video, { ...article, html }],
    "course",
    mirror,
  );
  assert.equal(rows[1].html, html);
});

test("old Admin display text exceeding a limit cannot blank an otherwise valid lesson", () => {
  const html = '<p>Before</p><div data-exhibit-card="picture"></div><p>After</p>';
  const node = {
    id: "picture", type: "image", triggerTime: 0, title: "Picture", description: "Desc", source: "Archive",
    url: video.url + "-picture",
  };
  for (const [key, max] of [["title", 255], ["description", 5000], ["source", 2000]] as const) {
    const atLimit = "文".repeat(max - 2) + "🌱";
    for (const copy of [atLimit, atLimit + "x"]) {
      const exhibit = { ...node, [key]: copy };
      const raw = [video, { ...article, html, nodes: [exhibit] }];
      const valid = copy.length === max;
      assert.equal(deliveryIssue(raw), valid ? undefined : "metadata");
      const rows = sanitiseLessonContents(raw, "course", mirror);
      assert.deepEqual(rows.map(row => row.id), ["seg", "article"]);
      assert.equal(rows[1].html, html);
      assert.equal(rows[1].nodes[0][key], valid ? copy : "文".repeat(max - 2) + "…");
      assert.equal(rows[1].nodes[0].url, node.url);
      assert.equal(exhibit[key], copy);
      const local = [{ ...article, html, nodes: [{ ...exhibit, url: "https://assets.example.test/fig.png" }] }];
      if (valid) assert.equal(validateLessonContents(local, "course", {allowExternalMedia:true})[0].nodes[0][key], copy);
      else assert.throws(() => validateLessonContents(local, "course", {allowExternalMedia:true}));
      const malformed = [{ ...article, nodes: [{ ...exhibit, url: "/unrelated/asset" }] }];
      assert.deepEqual(sanitiseLessonContents(malformed, "course", mirror), []);
      assert.deepEqual(sanitiseLessonContents([{ ...article, nodes: [exhibit, exhibit] }], "course", mirror), []);
    }
  }
  const title = "T".repeat(256);
  assert.equal(sanitiseLessonContents([{ ...video, title }], "course", mirror)[0].title, "T".repeat(254) + "…");
});

test("a preview matches an inline image after quoted attributes and spaces around src", () => {
  const url = video.url + "?language=en-GB";
  const node = { id: "inline-test", type: "image" as const, title: "Picture", triggerTime: 0, url };
  assert.deepEqual(excerptNodes({
    ...article, type: "text", mode: "lecture", nodes: [node, {...node, id:"hidden", url:video.url + "-locked"}],
    previewHtml: '<IMG alt="a > b" SRC = "' + url + '">',
  }, "course"), [node]);
});
test("a legacy oversized article cannot blank an independently valid video", () => {
  for (const length of [5 * 1024 * 1024 + 1, 6 * 1024 * 1024]) {
    const legacy = [video, { ...article, html: "x".repeat(length) }];
    assert.throws(() => validateLessonContents(legacy, "course"));
    assert.deepEqual(
      sanitiseLessonContents(legacy, "course", mirror).map((c) => c.id),
      ["seg"],
    );
    assert.deepEqual(sanitiseLessonContents(legacy, "course"), []);
  }
});
test("lesson links to the course's own static figures work", () => {
  const local = "/courses/alpha/lesson-1-image2.png";
  const html = sanitiseRichHtml('<a href="' + local + '">Source</a>', "alpha");
  assert.ok(html.includes('href="' + local + '"'));
});
test("language links preserve ordinary queries while the visitor trial resumes without stale playback", () => {
  // Design A §7.1 removes the learning-page language switch; BRIEF #15 keeps
  // the visitor trial flow, where switching language is a resume, not a click on Play.
  assert.equal(
    lessonLanguageHref(
      "/en-GB/portal/courses/alpha",
      "lessonId=two&modeSwitch=1&autoplay=1&viewMode=video",
      "zh-CN",
    ),
    "/zh-CN/portal/courses/alpha?lessonId=two&modeSwitch=1&autoplay=1&viewMode=video",
  );
  assert.equal(
    lessonLanguageHref(
      "/en-GB/portal/courses/alpha/public-lesson",
      "lessonId=two&modeSwitch=1&autoplay=1&viewMode=video&contentId=old",
      "zh-CN",
    ),
    "/zh-CN/portal/courses/alpha/public-lesson?lessonId=two&resume=1",
  );
});
test("a published lesson summary follows the selected media language", () => {
  const detail = toProductCourseDetail(
    {
      id,
      slug: "course",
      title: "Course",
      sections: [
        {
          id: "s",
          title: "Section",
          lessons: [
            {
              id: "l",
              title: "Lesson",
              summary: "English",
              mediaByLanguage: { "zh-CN": { summary: "中文", contents: [] } },
            },
          ],
        },
      ],
    } as Parameters<typeof toProductCourseDetail>[0],
    "2026-12-13",
  );
  assert.equal(
    lessonForLanguage(detail.sections[0].lessons[0], "zh-CN").summary,
    "中文",
  );
});

test("a published lesson summary is localized even when mediaByLanguage omits the requested language", () => {
  const detail = toProductCourseDetail(
    {
      id,
      slug: "course",
      title: "Course",
      defaultContentLanguage: "en-GB",
      learningLanguages: ["en-GB"],
      sections: [
        {
          id: "s",
          title: "Section",
          lessons: [
            {
              id: "l",
              title: "Lesson",
              titlesByLanguage: { "en-GB": "Lesson", "zh-CN": "中文课时" },
              summary: "English",
              summariesByLanguage: { "en-GB": "English", "zh-CN": "中文简介" },
              mediaByLanguage: { "en-GB": { summary: "English media", contents: [] } },
            },
          ],
        },
      ],
    } as Parameters<typeof toProductCourseDetail>[0],
    "2026-12-13",
  );
  const lesson = detail.sections[0].lessons[0];
  const zh = lessonForLanguage(lesson, "zh-CN", detail.defaultContentLanguage);
  assert.equal(zh.title, "中文课时");
  assert.equal(zh.summary, "中文简介");
  for (const blank of ["", "  "]) {
    assert.equal(
      lessonForLanguage({ ...lesson, summariesByLanguage: { "zh-CN": blank } }, "zh-CN", "en-GB").summary,
      "English media",
    );
    assert.equal(
      lessonForLanguage({
        ...lesson,
        summariesByLanguage: { "zh-CN": blank },
        mediaByLanguage: { "en-GB": { summary: "", durationSeconds: 60, contents: [] } },
      }, "zh-CN", "en-GB").summary,
      "English",
    );
  }
});

test("legacy detail pages use the subtitle while home and catalogue cards keep the description", () => {
  const legacy = { subtitle: "Short introduction", description: "Complete overview" };
  for (const locale of ["en-GB", "zh-CN"]) {
    assert.equal(localizedCourseCopy(legacy, locale, "detail").summary, legacy.subtitle);
    assert.equal(localizedCourseCopy(legacy, locale).summary, legacy.description);
    for (const subtitle of [undefined, "", "  "]) {
      assert.equal(localizedCourseCopy({ ...legacy, subtitle }, locale, "detail").summary, legacy.description);
    }
  }
});

test("translated short descriptions take priority over legacy text on both cards and detail pages", () => {
  const course = {
    subtitle: "Legacy subtitle",
    description: "Legacy overview",
    defaultContentLanguage: "zh-CN",
    detailByLanguage: {
      "en-GB": { shortDescription: "English introduction" },
      "zh-CN": { shortDescription: "中文简介" },
    },
  };
  for (const surface of ["catalogue", "detail"] as const) {
    assert.equal(localizedCourseCopy(course, "en-GB", surface).summary, "English introduction");
    assert.equal(localizedCourseCopy(course, "zh-CN", surface).summary, "中文简介");
    const partial = { ...course, detailByLanguage: { "zh-CN": course.detailByLanguage["zh-CN"], "en-GB": { overview: "English text" } } };
    assert.equal(localizedCourseCopy(partial, "en-GB", surface).summary, "中文简介");
  }
});

test("missing and explicitly removed copy cannot borrow another course's objectives", () => {
  const empty = { description: "Own course", outcomes: [] };
  assert.deepEqual(localizedCourseCopy(empty, "zh-CN").outcomes, []);
  const old = {
    ...empty,
    outcomes: ["Former"],
    detailByLanguage: { "zh-CN": { outcomes: [], shortDescription: "本课" } },
  };
  assert.deepEqual(localizedCourseCopy(old, "zh-CN"), {
    summary: "本课",
    outcomes: [],
  });
  assert.deepEqual(localizedCourseCopy(old, "en-GB").outcomes, ["Former"]);
});

test("inline image migration and trial respect the exact course asset scope", () => {
  const url = video.url + "?language=en-GB";
  const node = {
    id: "inline-test",
    type: "image" as const,
    title: "Picture",
    triggerTime: 0,
    url,
  };
  const privateNode = { ...node, id: "hidden", url: video.url + "-other" };
  const nodes = [node, privateNode];
  const excerpt = '<p>First</p><img src="' + url + '">';
  assert.deepEqual(
    excerptNodes({
      ...article,
      mode: "lecture",
      type: "text",
      nodes,
      previewHtml: excerpt,
    }, "course"),
    [node],
  );
  const old = [
    {
      ...article,
      html: '<p>Retained</p><img src="data:image/png;base64,AAA=">',
    },
    video,
  ];
  const restored = sanitiseLessonContents(old, "course", mirror);
  assert.deepEqual(
    restored.map((c) => c.id),
    ["article", "seg"],
  );
  assert.equal(restored[0].html, "<p>Retained</p>");
  for (const href of [
    "/courses/foreign/picture.png",
    "/courses/alpha/../file.png",
    "//elsewhere.invalid/image.png",
  ]) {
    assert(
      !sanitiseRichHtml('<a href="' + href + '">text</a>', "alpha").includes(
        "href=",
      ),
    );
  }
});

test("the actual byte boundary applies to non-ASCII full text plus preview", () => {
  assert.equal(
    deliveryIssue([{ html: "a".repeat(LESSON_CONTENT_LIMITS.htmlCharacters) }]),
    undefined,
  );
  const html = "学".repeat(3000000);
  assert.equal(deliveryIssue([{ html, previewHtml: html }]), "bytes");
});

test("empty published resources stay empty, without demo or stale fallback", () => {
  const lesson = {
    mediaByLanguage: {
      "zh-CN": { exploration: { readings: [], exhibits: [] } },
    },
    exploration: {
      readings: [
        {
          id: "old",
          title: "Removed",
          kind: "book" as const,
          author: "test",
          lessonNumber: "01",
          description: "",
        },
      ],
      exhibits: [],
    },
  };
  assert.deepEqual(
    courseExploration({ sections: [{ lessons: [lesson] }] }, "zh-CN"),
    { readings: [], exhibits: [] },
  );
  const translated = { ...lesson, mediaByLanguage: { "zh-CN": {} } };
  const course = { sections: [{ lessons: [translated] }] };
  assert.deepEqual(courseExploration(course, "zh-CN"), { readings: [], exhibits: [] });
  assert.deepEqual(courseExploration(course, "en-GB")?.readings.map(entry => entry.id), ["old"]);
  assert.deepEqual(courseExploration({ sections: [] }), {
    readings: [],
    exhibits: [],
  });
});
