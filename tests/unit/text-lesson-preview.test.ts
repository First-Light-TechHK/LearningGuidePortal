import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonContent } from "../../contracts/lesson-content";
import { textLessonPreviewPolicy } from "../../lib/textLessonPreview";
import { textExhibitCardIds } from "../../lib/textExhibitLayout";
import { excerptNodes } from "../../services/textExcerptNodes";
import { buildTextLessonPreview } from "../../services/textLessonPreview";
import { isolate, setCookie, clearCookies, SESSION_COOKIE, jsonRequest } from "../io/harness";
import { verifiedUser, readProductData, writeProductData, COURSE_ID, PREVIEW_LP } from "./helpers/my-learning";

const points: LessonContent[] = [1, 2, 3, 4].map(index => ({ id: `text-${index}`, title: `Point ${index}`, type: "text", mode: "lecture", html: `<p>SECRET-${index}</p>`, nodes: [] }));

test("text preview includes exhibit cards in 1.1 and withholds those in 1.2", () => {
  const contents: LessonContent[] = ["visible", "hidden"].map((id, index) => ({ ...points[index], exhibitMode: "authored", html: `<div data-exhibit-card="${id}"></div><p>Text</p>`, nodes: [{ id, title: id, type: "image", url: `https://media.test/${id}.png`, triggerTime: 0 }] }));
  const preview = buildTextLessonPreview({ body: "", contents }, "course", false);
  assert.match(preview.contents[0].html!, /data-exhibit-card="visible"/);
  assert.deepEqual(preview.contents[0].nodes.map(node => node.id), ["visible"]);
  assert.doesNotMatch(JSON.stringify(preview), /hidden\.png|data-exhibit-card=\\"hidden/);
});

test("inline exhibit references in the first point retain only their own media", () => {
  const media = (number: number) =>
    `/api/course-media/course/00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const nodes = [
    { id: "1-video", title: "Visible video", type: "video" as const, url: media(1), triggerTime: 0 },
    { id: "2-image", title: "Visible image", type: "image" as const, url: media(2), triggerTime: 0 },
    { id: "3-locked", title: "Locked image", type: "image" as const, url: media(3), triggerTime: 0 },
  ];
  const firstPoint = `<p>
    <span data-exhibit-card="1-video">Watch</span>
    <img alt="Diagram" src="${media(2)}" data-exhibit-card="2-image">
  </p>`;
  const lockedPoint = `<p><img src="${media(3)}" data-exhibit-card="3-locked"></p>`;
  const source: LessonContent = {
    ...points[0],
    html: firstPoint + lockedPoint,
    previewHtml: firstPoint,
    nodes: [...nodes, { id: "inactive", title: "Inactive", type: "image", url: media(4), triggerTime: 0, active: false }],
  };
  const preview = buildTextLessonPreview({ body: "", contents: [source] }, "course", false);
  assert.deepEqual(preview.contents[0].nodes.map(node => node.id), ["1-video", "2-image"]);
  assert.match(preview.contents[0].html!, /data-exhibit-card="1-video"/);
  assert.match(preview.contents[0].html!, /data-exhibit-card="2-image"/);
  assert.doesNotMatch(JSON.stringify(preview), /3-locked|Locked image|000000000003/);
  const full = buildTextLessonPreview({ body: "", contents: [source] }, "course", true);
  assert.equal(full.contents[0].nodes.length, 3);
});

test("reference parsing accepts numeric historical IDs and ignores attributes inside quoted values", () => {
  const html = `<SPAN title=' data-exhibit-card="fake"' data-exhibit-card="7-video">Watch</SPAN>
    <img alt="a > b" DATA-EXHIBIT-CARD = '8-image' src="/figure">
    <div data-exhibit-card="9-legacy"></div>`;
  assert.deepEqual([...textExhibitCardIds(html)], ["7-video", "8-image", "9-legacy"]);
});

test("an image URL cannot expose a locked linked node with the same source", () => {
  const url = "/api/course-media/course/00000000-0000-4000-8000-000000000001";
  const hidden = { id: "inline-hidden", type: "image" as const, title: "Private", url, triggerTime: 0 };
  const visible = { id: "inline-visible", type: "image" as const, title: "Picture", url, triggerTime: 0 };
  const content: LessonContent = {
    ...points[0],
    html: `<img src="${url}"><span data-exhibit-card="inline-hidden">Locked</span>`,
    previewHtml: `<img src="${url}">`,
    nodes: [visible, hidden],
  };
  assert.deepEqual(excerptNodes(content, "course").map(node => node.id), ["inline-visible"]);
});

test("comments and non-rendered containers cannot unlock exhibit media", () => {
  const url = "/api/course-media/course/00000000-0000-4000-8000-000000000001";
  const privateNode = { id: "private", type: "image" as const, title: "Private", url, triggerTime: 0 };
  const hiddenImage = { id: "inline-private", type: "image" as const, title: "Private image", url, triggerTime: 0 };
  const reference = `<span data-exhibit-card="private">Private</span><img src="${url}">`;
  for (const wrap of [
    (value: string) => `<!-- ${value} -->`,
    (value: string) => `<script>${value}</script>`,
    (value: string) => `<template>${value}</template>`,
    (value: string) => `<svg>${value}</svg>`,
  ]) {
    const source: LessonContent = {
      ...points[0], html: wrap(reference), previewHtml: wrap(reference),
      nodes: [privateNode, hiddenImage],
    };
    assert.deepEqual(excerptNodes(source, "course"), []);
    const preview = buildTextLessonPreview({ body: "", contents: [source] }, "course", false);
    assert.deepEqual(preview.contents[0].nodes, []);
    assert.doesNotMatch(preview.contents[0].html!, /private|Private|000000000001/);
  }
});

test("text preview caps configured and default access at 1.1 and preserves entitled material", () => {
  const source = { body: "ALTERNATIVE-SECRET", contents: [points[0], { ...points[0], id: "inactive", active: false }, { id: "video", title: "Video", type: "video", mode: "lecture", url: "https://media.test/video.mp4", nodes: [] } as LessonContent, ...points.slice(1)] };
  const projection = buildTextLessonPreview(source, "course", false);
  assert.equal(projection.textPreview?.rule, "first-point"); assert.equal(projection.body, "");
  assert.match(projection.contents[0].html!, /SECRET-1/);
  assert.deepEqual(projection.contents[2], { id: "text-2", title: "Point 2", type: "text", mode: "lecture", nodes: [] });
  assert.doesNotMatch(JSON.stringify(projection), /SECRET-[234]/);
  const full = buildTextLessonPreview(source, "course", true);
  assert.equal(full.textPreview, undefined); assert.match(JSON.stringify(full), /SECRET-4/); assert.equal(full.body, source.body);
  const configured = buildTextLessonPreview({ ...source, preview: { textPointCount: 3, videoLimitSeconds: 60 } }, "course", false);
  assert.deepEqual(configured.textPreview, projection.textPreview);
});

test("an empty projected previewHtml never marks authored text as a readable full point", () => {
  const source: LessonContent = {
    ...points[0], id: "zh-text", title: "中文文本",
    html: "<h1>第一节</h1><p>正文内容</p>", previewHtml: "",
  };
  const preview = buildTextLessonPreview({ body: "", contents: [source], preview: { textPointCount: 1, videoLimitSeconds: 30 } }, "course", false);
  assert.equal(preview.textPreview?.points["zh-text"], "locked");
  assert.deepEqual(preview.contents[0], { id: "zh-text", title: "中文文本", type: "text", mode: "lecture", nodes: [] });
  assert.doesNotMatch(JSON.stringify(preview), /正文内容/);
});

test("a sole numbered text point is complete, legacy bodies keep half-text, and PDF 1.1 stays locked", () => {
  const sole = buildTextLessonPreview({ body: "", contents: [points[0]] }, "course", false);
  assert.equal(sole.contents[0].html, points[0].html);
  assert.equal(buildTextLessonPreview({ body: "中文😀abcdef", contents: [] }, "course", false).body, "中文😀ab");
  const pdf = buildTextLessonPreview({ body: "", contents: [{ ...points[0], type: "pdf", url: "https://media.test/protected.pdf" }, points[1]] }, "course", false);
  assert.deepEqual(pdf.textPreview?.points, { "text-1": "locked", "text-2": "locked" });
  assert.ok(!JSON.stringify(pdf).includes("protected.pdf"));
  assert.doesNotThrow(() => buildTextLessonPreview({ body: "", contents: [{ ...points[0], html: "" }] }, "course", false));
});

test("public Admin text uses only the projected preview and enrolled text keeps its original ID and full body", () => {
  const article = {
    ...points[0],
    html: "<h1>Allowed</h1><p>PUBLIC</p><h1>Hidden</h1><p>AFTER-CUTOFF</p>",
    previewHtml: "<h1>Allowed</h1><p>PUBLIC</p><script>REMOVED</script>",
  };
  const lesson = { body: "", contents: [article], preview: { textPointCount: 1, videoLimitSeconds: 25 } };
  const guest = buildTextLessonPreview(lesson, "course", false, { adminCourseId: "upstream" });
  assert.equal(guest.contents[0].id, article.id);
  assert.match(guest.contents[0].html!, /PUBLIC/);
  assert.doesNotMatch(JSON.stringify(guest), /AFTER-CUTOFF|REMOVED/);
  const enrolled = buildTextLessonPreview(lesson, "course", true, { adminCourseId: "upstream" });
  assert.equal(enrolled.contents[0].id, article.id);
  assert.match(enrolled.contents[0].html!, /AFTER-CUTOFF/);
});

test("old Admin projections do not expose a full multi-point chapter while an old single point remains readable", () => {
  const single = { ...points[0], html: "<h1>One</h1><p>Historical point</p>" };
  const multiple = { ...single, html: single.html + "<h1>Two</h1><p>AFTER-CUTOFF</p>" };
  const project = (content: LessonContent) => buildTextLessonPreview({ body: "", contents: [content] }, "course", false, { adminCourseId: "upstream" });
  assert.match(project(single).contents[0].html!, /Historical point/);
  assert.doesNotMatch(JSON.stringify(project(multiple)), /AFTER-CUTOFF/);
});

test("split Admin text contents follow their own projected previewHtml excerpt", () => {
  const lesson = {
    body: "",
    contents: [
      { id: "text-1", title: "One", type: "text" as const, mode: "lecture" as const, html: "<h1>One</h1><p>FIRST-PUBLIC</p>", previewHtml: "<h1>One</h1><p>FIRST-PUBLIC</p>", nodes: [] },
      { id: "text-2", title: "Two", type: "text" as const, mode: "lecture" as const, html: "<h1>Two</h1><p>SECOND-PUBLIC</p>", previewHtml: "<h1>Two</h1><p>SECOND-PUBLIC</p>", nodes: [] },
      { id: "text-3", title: "Three", type: "text" as const, mode: "lecture" as const, html: "<h1>Three</h1><p>THIRD-HIDDEN</p>", previewHtml: "", nodes: [{ id: "hidden", title: "Hidden", type: "image" as const, url: "https://media.test/hidden.png", triggerTime: 0 }] },
    ],
    preview: { textPointCount: 1, videoLimitSeconds: 30 },
  };
  const guest = buildTextLessonPreview(lesson, "course", false);
  assert.deepEqual(guest.textPreview?.points, { "text-1": "full", "text-2": "full", "text-3": "locked" });
  assert.match(guest.contents[0].html!, /FIRST-PUBLIC/);
  assert.match(guest.contents[1].html!, /SECOND-PUBLIC/);
  assert.deepEqual(guest.contents[2], { id: "text-3", title: "Three", type: "text", mode: "lecture", nodes: [] });
  assert.doesNotMatch(JSON.stringify(guest), /THIRD-HIDDEN|hidden\.png/);
  const full = buildTextLessonPreview(lesson, "course", true);
  assert.equal(full.textPreview, undefined);
  assert.match(full.contents[2].html!, /THIRD-HIDDEN/);
  assert.equal(full.contents[2].nodes.length, 1);
});

test("empty projected previewHtml locks its content while projections without previewHtml keep first-point access", () => {
  const blank: LessonContent[] = ["", "   "].map((previewHtml, index) => ({
    id: `blank-${index + 1}`, title: `Blank ${index + 1}`, type: "text", mode: "lecture",
    html: `<p>HIDDEN-${index + 1}</p>`, previewHtml, nodes: [],
  }));
  const locked = buildTextLessonPreview({ body: "", contents: blank, preview: { textPointCount: 1, videoLimitSeconds: 30 } }, "course", false);
  assert.deepEqual(locked.textPreview?.points, { "blank-1": "locked", "blank-2": "locked" });
  assert.doesNotMatch(JSON.stringify(locked), /HIDDEN-/);
  for (const content of locked.contents) {
    assert.equal("html" in content, false);
    assert.deepEqual(content.nodes, []);
  }
  const old = buildTextLessonPreview({ body: "", contents: points.slice(0, 2), preview: { textPointCount: 1, videoLimitSeconds: 30 } }, "course", false);
  assert.deepEqual(old.textPreview?.points, { "text-1": "full", "text-2": "locked" });
  assert.match(old.contents[0].html!, /SECRET-1/);
  assert.doesNotMatch(JSON.stringify(old), /SECRET-2/);
});

test("text preview policy reads previewHtml from mapped contents before sanitisation strips it", () => {
  const mapped: LessonContent[] = [
    { ...points[0], id: "text-1", html: "<p>ONE</p>", previewHtml: "<p>ONE</p>" },
    { ...points[1], id: "text-2", html: "<p>TWO</p>", previewHtml: "<p>TWO</p>" },
    { ...points[2], id: "text-3", html: "<p>THREE</p>", previewHtml: "" },
    { ...points[3], id: "text-4", html: "<p>FOUR</p>", previewHtml: "  " },
  ];
  assert.deepEqual(textLessonPreviewPolicy(mapped, { textPointCount: 1, videoLimitSeconds: 30 }).points, {
    "text-1": "full", "text-2": "full", "text-3": "locked", "text-4": "locked",
  });
  const legacy = mapped.map(content => { const copy = { ...content }; delete copy.previewHtml; return copy; });
  assert.deepEqual(textLessonPreviewPolicy(legacy, { textPointCount: 1, videoLimitSeconds: 30 }).points, {
    "text-1": "full", "text-2": "locked", "text-3": "locked", "text-4": "locked",
  });
});

test("preview study validation follows split previewHtml boundaries", async () => {
  const { toProductCourseDetail } = await import("../../lib/adminCourseAdapter");
  const { validateStudyTarget } = await import("../../modules/study/progress");
  const contents = [
    { id: "text-1", title: "One", type: "text", mode: "lecture", html: "<p>ONE</p>", previewHtml: "<p>ONE</p>", nodes: [] },
    { id: "text-2", title: "Two", type: "text", mode: "lecture", html: "<p>TWO</p>", previewHtml: "<p>TWO</p>", nodes: [] },
    { id: "text-3", title: "Three", type: "text", mode: "lecture", html: "<p>THREE</p>", previewHtml: "", nodes: [] },
  ];
  const course = toProductCourseDetail({
    id: "course-id", slug: "split", title: "Split", category: "Science", defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "Section", lessons: [{
      id: "lesson", title: "Lesson", isPublic: true,
      trial: { videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-2", textCutoffCode: "T2" },
      contents,
    }] }],
  }, "2026-12-20");
  const event = { userId: "user", courseId: course.id, lessonId: "lesson", event: "open" as const, seconds: 0, clientEventId: "open", learningMode: "text" as const };
  assert.equal(validateStudyTarget(course, { ...event, contentId: "text-2" }, "preview"), null);
  assert.throws(() => validateStudyTarget(course, { ...event, contentId: "text-3" }, "preview"), /outside the preview/);
});

test("preview study API rejects locked text points and completion after expiry while valid access retains all points", async () => {
  const { restore } = await isolate("lg-text-preview-");
  try {
    const store = await import("../../services/productStore"), user = await verifiedUser(store, "text-preview@example.test");
    const data = await readProductData(), course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
    course.sections[0].lessons.find((item: { id: string }) => item.id === PREVIEW_LP).contents = points;
    await writeProductData(data);
    const event = { userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, learningMode: "text" as const, contentId: "text-2", event: "open" as const, seconds: 0, clientEventId: "blocked-point" };
    await assert.rejects(store.recordStudyEvent(event, "preview"), /outside the preview/);
    await assert.rejects(store.recordStudyEvent({ ...event, event: "complete" }, "preview"), /cannot be completed/);
    const initial = await store.recordStudyEvent({ ...event, contentId: "text-1", clientEventId: "allowed-point" }, "preview");
    // 42db8b9: a preview never persists learning state. A point inside the preview
    // range is accepted (no throw) but records nothing, so a preview cannot create a
    // My Learning card, a resume position or any Study history.
    assert.equal(initial, null, "a permitted preview point records nothing");
    const afterPreview = await readProductData();
    assert.equal(afterPreview.studyRecords.length, 0, "a preview writes no Study record");
    assert.equal(afterPreview.studyEvents.length, 0, "a preview writes no Study event");
    const { quote } = await store.createQuote(user.id, "everything-pc-6"); await store.completeDemoCheckout(user.id, quote.id);
    await store.recordStudyEvent(event);
    const route = await import("../../app/api/study/preview/route");
    clearCookies(); assert.equal((await route.POST(jsonRequest("POST", "http://localhost/api/study/preview", event))).status, 401);
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    assert.equal((await route.POST(jsonRequest("POST", "http://localhost/api/study/preview", { ...event, clientEventId: "entitled-api" }))).status, 200);
    const expired = await readProductData(); expired.entitlements.forEach((item: { validTo: string }) => { item.validTo = new Date(0).toISOString(); }); await writeProductData(expired);
    await assert.rejects(store.recordStudyEvent({ ...event, clientEventId: "expired-paid" }), /access is required/);
    await assert.rejects(store.recordStudyEvent({ ...event, clientEventId: "expired-preview" }, "preview"), /outside the preview/);
    assert.equal((await route.POST(jsonRequest("POST", "http://localhost/api/study/preview", { ...event, clientEventId: "expired-api" }))).status, 400);
    assert.equal((await route.POST(jsonRequest("POST", "http://localhost/api/study/preview", { ...event, event: "complete", clientEventId: "expired-complete" }))).status, 403);
    assert.equal((await store.getLearningOverview(user.id)).courses[0].currentContentId, "text-2", "access changes never rewrite historical cursor");
  } finally { await restore(); }
});
