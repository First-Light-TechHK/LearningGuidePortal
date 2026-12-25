import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import { lessonLanguageHref } from "../../lib/lessonLanguageNavigation";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

const snapshot: LessonBookmarkSnapshot = { versions: { lesson: { video: 'v', text: 't' } }, bookmarks: { lesson: {
  video: { mode: 'video', contentId: 'v2', contentVersion: 'v', positionMs: 12345, revision: 1, clientEventId: 'v', updatedAt: '2026-01-02', lpNumber: '1.2' },
  text: { mode: 'text', contentId: 't2', contentVersion: 't', paragraphId: 't2:paragraph:5', revision: 1, clientEventId: 't', updatedAt: '2026-01-01', lpNumber: '1.2' },
} } };
test('Lesson entry resumes valid bookmarks regardless of completion, starts new Lessons and continues across languages', () => {
  const input = { lessonId: 'lesson', snapshot, completed: false, courseMode: 'text' as const };
  assert.deepEqual(resolveLessonEntry(input), { preferredMode: 'video', initialContentId: 'v2', bookmarkRestore: 'lp' });
  assert.equal(resolveLessonEntry({ ...input, requestedMode: 'text' }).preferredMode, 'video', 'stale URL cannot select an older mode');
  assert.deepEqual(resolveLessonEntry({ ...input, completed: true }), { preferredMode: 'video', initialContentId: 'v2', bookmarkRestore: 'lp' });
  assert.deepEqual(resolveLessonEntry({ ...input, lessonId: 'new' }), { preferredMode: 'text', initialContentId: null, bookmarkRestore: 'start' });
  assert.equal(resolveLessonEntry({ ...input, completed: true, languageContinuation: true }).initialContentId, 'v2');
  for(const completed of [false,true]) assert.deepEqual(resolveLessonEntry({...input,completed,languageContinuation:true,requestedMode:'text'}),{preferredMode:'text',initialContentId:'t2',bookmarkRestore:'position'},'language continuation uses the current mode even when another mode has a newer bookmark');
  assert.equal(resolveLessonEntry({ ...input, requestedMode: 'text', switchingMode: true }).initialContentId, 't2');
  assert.equal(resolveLessonEntry({ ...input, snapshot: { ...snapshot, versions: { lesson: {} } } }).bookmarkRestore, 'start');
  assert.equal(resolveLessonEntry({ ...input, completed: true, snapshot: { ...snapshot, versions: { lesson: {} } } }).bookmarkRestore, 'start', 'completion cannot revive an outdated bookmark');
});
test('language links keep ordinary queries while the visitor trial resumes without stale playback parameters', () => {
  const query = 'lessonId=lesson&viewMode=text&contentId=old&modeSwitch=1&autoplay=1&foo=bar';
  assert.equal(lessonLanguageHref('/en-GB/portal/courses/course/public-lesson', query, 'zh-CN'),
    '/zh-CN/portal/courses/course/public-lesson?lessonId=lesson&foo=bar&resume=1',
    'switching language on the visitor trial is a resume, never a second click on Play');
  for (const path of ['/account/learn/course', '/portal/courses/course', '/portal/courses']) {
    assert.equal(lessonLanguageHref('/en-GB' + path, query, 'zh-CN'), '/zh-CN' + path + '?' + query, 'ordinary pages keep their query unchanged');
  }
  assert.equal(lessonLanguageHref('/zh-CN/subscription', 'planId=p', 'en-GB'), '/en-GB/subscription?planId=p');
  assert.equal(lessonLanguageHref('/en-GB/portal/courses', '', 'zh-CN'), '/zh-CN/portal/courses');
});

test("a valid bookmark's own mode outranks a saved Course preference across entry links and single-mode fallbacks", () => {
  const input = { lessonId: "lesson", snapshot, completed: true, courseMode: "text" as const, preferredCourseMode: "text" as const };
  assert.deepEqual(resolveLessonEntry({ ...input, switchingMode: true, requestedMode: "video" }),
    { preferredMode: "video", initialContentId: "v2", bookmarkRestore: "lp" }, "switching modes resumes that mode's checkpoint");
  assert.deepEqual(resolveLessonEntry({ ...input, languageContinuation: true, requestedMode: "video", availableModes: ["video"] }),
    { preferredMode: "video", initialContentId: "v2", bookmarkRestore: "lp" });
  const onlyVideoBookmark = { ...snapshot, bookmarks: { lesson: { video: snapshot.bookmarks.lesson.video } } };
  assert.deepEqual(resolveLessonEntry({ ...input, snapshot: onlyVideoBookmark, availableModes: ["video", "text"] }),
    { preferredMode: "video", initialContentId: "v2", bookmarkRestore: "lp" }, "the valid checkpoint's mode wins even when it differs from the saved preference");
});

test("a new Lesson uses the language preference, unique mode or falls back to start, without reviving a completed Lesson", () => {
  const empty: LessonBookmarkSnapshot = { versions: { lesson: { video: "v", text: "t" } }, bookmarks: {} };
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: empty, completed: false, courseMode: "text", preferredLanguageMode: "text" }),
    { preferredMode: "text", initialContentId: null, bookmarkRestore: "start" });
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: empty, completed: true, courseMode: "video", preferredLanguageMode: "text", availableModes: ["video"] }),
    { preferredMode: "video", initialContentId: null, bookmarkRestore: "start" }, "the only available mode wins when the preference is unavailable");
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: empty, completed: true, courseMode: "video", availableModes: ["video"] }),
    { preferredMode: "video", initialContentId: null, bookmarkRestore: "start" });
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: empty, completed: false, courseMode: null, preferredCourseMode: null }),
    { preferredMode: null, initialContentId: null, bookmarkRestore: "start" }, "multi-mode entry without a preference asks instead of guessing");
  const textBookmark = { ...snapshot, bookmarks: { lesson: { text: snapshot.bookmarks.lesson.text } } };
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: textBookmark, completed: false, courseMode: "video", switchingMode: true, requestedMode: "video" }),
    { preferredMode: "video", initialContentId: null, bookmarkRestore: "start" }, "switching to a mode without a checkpoint starts from the beginning");
  assert.deepEqual(resolveLessonEntry({ lessonId: "lesson", snapshot: snapshot, completed: true, courseMode: "video", preferredLanguageMode: "text" }),
    { preferredMode: "video", initialContentId: "v2", bookmarkRestore: "lp" }, "completed Lessons still resume their valid checkpoint mode");
});
