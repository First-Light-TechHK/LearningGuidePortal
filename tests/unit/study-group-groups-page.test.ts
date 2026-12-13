import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import en from "../../messages/en-GB.json";
import zh from "../../messages/zh-CN.json";
const createForm = readFileSync(new URL("../../components/portal/CreateStudyGroupForm.tsx", import.meta.url), "utf8");
import { fillCount, groupCourseLabel, PHONE_LAYOUT_QUERY, revealOnPhone, sessionFullForViewer, STUDY_GROUP_REQUEST_TIMEOUT_MS, studyGroupFormProblem, studyGroupIdFromQuery, studyGroupPath, studyGroupRequest, studyGroupSignInHref, studyGroupsPageHref } from "../../components/portal/studyGroupClient";
import { discoverEmptyCopy, groupAnswerStep, joinGate, latestOnly, mineEmptyCopy, paneStatusAfterGroup, studyGroupListFailurePlace, waitingDialogStep } from "../../modules/group-study/uiState";

// Round 2 of the SG groups-page QA fixes (lg-qa/sg-tutor-qa-2026-10-19.md
// section 二 and the final review's r1/r2/r4 items). Each test names its item.

const app = readFileSync(new URL("../../components/portal/StudyGroupsApp.tsx", import.meta.url), "utf8");
const authLink = readFileSync(new URL("../../components/portal/AuthNavigationLink.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../../components/portal/study-groups.module.css", import.meta.url), "utf8");

function form(fields: Array<{ valueMissing?: boolean; rangeUnderflow?: boolean }>) {
  return { checkValidity: () => fields.every((field) => !field.valueMissing && !field.rangeUnderflow), elements: fields.map((validity) => ({ validity })) };
}

// The media block for phones (max-width: 800px).
function phoneRules() {
  return css.slice(css.indexOf("@media (max-width: 800px)"));
}

test("r2-B4 / r1-F-4: the waiting dialog renews at once when visible or online, and a terminal re-enter closes it", () => {
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { seated: true } }), { kind: "keep" });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { seated: false, occupancy: 1, state: "starting_soon" } }), { kind: "reenter" });
  for (const code of ["session_full", "session_unavailable", "session_not_open", "forbidden", "unauthenticated", "course_access_required"]) {
    assert.deepEqual(waitingDialogStep({ ok: false, code, data: null }), { kind: "close", errorCode: code, notice: null }, code);
  }
  // A transient failure keeps waiting; the next beat tries again.
  for (const code of ["network", "error", "unavailable"]) assert.deepEqual(waitingDialogStep({ ok: false, code, data: null }), { kind: "keep" }, code);
  // A successful re-enter answers { occupancy }: keep waiting.
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { occupancy: 2 } }), { kind: "keep" });
  assert.match(app, /document\.addEventListener\("visibilitychange", wake\);\s*window\.addEventListener\("online", wake\);/);
  assert.match(app, /const wake = \(\) => \{ if \(document\.visibilityState === "visible"\) void beat\(\); \};/);
  assert.match(app, /document\.removeEventListener\("visibilitychange", wake\);\s*window\.removeEventListener\("online", wake\);/);
  assert.match(app, /if \(!stopped\) settleWaiting\(waitingDialogStep\(entered\), sessionId\);/);
  assert.match(app, /setDialog\(null\);\s*setWaitingSession\(null\);\s*setNotice\(step\.notice\);\s*setErrorCode\(step\.errorCode \?\? "idle"\);/);
});

test("r1-F-3: a missing field is reported before a Start Time in the past", () => {
  assert.equal(studyGroupFormProblem(form([{ valueMissing: true }, { rangeUnderflow: true }])), "validation");
  assert.equal(studyGroupFormProblem(form([{ rangeUnderflow: true }, { valueMissing: true }])), "validation");
  assert.equal(studyGroupFormProblem(form([{}, { rangeUnderflow: true }])), "start_in_past");
  assert.equal(studyGroupFormProblem(form([{}, {}])), null);
});

test("r4-N10: group refresh clears its error, a lost sign-in always shows, asked-for loads show, the error code clears", () => {
  // N10-a: a refresh that loads the group drops the failed-open panel.
  assert.equal(groupAnswerStep({ ok: true, code: "ok", shown: false, poll: true }), "show");
  assert.match(app, /setSelected\(result\.data\);\s*\/\/[^\n]*\n\s*setGroupError\(null\);/);
  // N10-b / N10-c: only a poll after the first load swallows its failure, and never a lost sign-in.
  const place = (input: { poll: boolean; loadedOnce: boolean; code: string }) => studyGroupListFailurePlace({ ...input, discoverOnly: false });
  assert.equal(place({ poll: true, loadedOnce: true, code: "error" }), "none");
  assert.equal(place({ poll: true, loadedOnce: true, code: "network" }), "none");
  assert.equal(place({ poll: true, loadedOnce: true, code: "unauthenticated" }), "pane");
  assert.equal(place({ poll: false, loadedOnce: true, code: "error" }), "pane");
  assert.equal(place({ poll: true, loadedOnce: false, code: "error" }), "pane");
  assert.match(app, /showFailure\(myResult\.ok \? discoverResult\.code : myResult\.code\);/);
  // N10-d: back from the error pane to the lists, the stale code goes.
  assert.match(app, /setStatus\("ready"\);\s*if \(listFailed\.current\) \{\s*\/\/[^\n]*\n\s*listFailed\.current = false;\s*setErrorCode\("idle"\);\s*\}/);
});

test("r4-N12-a: on a phone the details scroll into view before the group request", () => {
  const scrolled: ScrollIntoViewOptions[] = [];
  const element = { scrollIntoView: (options: ScrollIntoViewOptions) => { scrolled.push(options); } };
  revealOnPhone(element, (query) => ({ matches: query === PHONE_LAYOUT_QUERY }));
  assert.deepEqual(scrolled, [{ behavior: "smooth", block: "start" }]);
  revealOnPhone(element, () => ({ matches: false }));
  revealOnPhone(null, () => ({ matches: true }));
  assert.equal(scrolled.length, 1, "only in the phone layout, and only with an element");
  const scroll = app.indexOf("if (options.reveal) revealOnPhone(mainRef.current, window.matchMedia);");
  const request = app.indexOf("await readOpenGroup(id, false);");
  assert.ok(scroll > 0 && request > 0);
  assert.ok(scroll < request, "the scroll comes before the await");
});

test("M1: sidebar titles truncate, detail text wraps and About keeps its line breaks", () => {
  assert.match(css, /\.card h3 \{[^}]*white-space: nowrap;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/);
  assert.equal((app.match(/<h3>\{group\.title\}<\/h3>/g) || []).length, 2);
  assert.match(app, /<h2 className=\{styles\.groupTitle\}>\{selected\.title\}<\/h2>/);
  for (const selector of [".groupTitle", ".facts p", ".sessionBody", ".waitingTitle", ".waitingFocus + p", ".memberCol li", ".attendeeList"]) {
    const rule = new RegExp(`(?:^|\\n)${selector.replace(/[.+]/g, (char) => `\\${char}`)} \\{[^}]*overflow-wrap: anywhere[^}]*\\}`);
    assert.match(css, rule, selector);
  }
  assert.match(css, /\.cardAbout \{[^}]*white-space: nowrap;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/);
  assert.match(css, /\.aboutBody \{[^}]*overflow-wrap: anywhere;[^}]*white-space: pre-line;[^}]*\}/);
});

test("BUG-0440: both sidebar lists use the About excerpt with single-line ellipsis", () => {
  assert.equal((app.match(/className=\{styles\.cardAbout\}>\{group\.about\}/g) || []).length, 2);
  assert.match(css, /\.cardAbout \{[^}]*white-space: nowrap;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/);
  assert.match(css, /\.card h3 \{[^}]*font-weight: 700;/);
});

test("M2: Hosted by Me has its own empty line, and no empty line shows before the lists load", () => {
  assert.equal(mineEmptyCopy({ signedIn: true, listsLoaded: false, filter: "all", count: 0 }), null);
  assert.equal(mineEmptyCopy({ signedIn: true, listsLoaded: true, filter: "all", count: 0 }), "noMine");
  assert.equal(mineEmptyCopy({ signedIn: true, listsLoaded: true, filter: "host", count: 0 }), "noHosted");
  assert.equal(mineEmptyCopy({ signedIn: true, listsLoaded: true, filter: "host", count: 1 }), null);
  assert.equal(mineEmptyCopy({ signedIn: false, listsLoaded: true, filter: "all", count: 0 }), null);
  assert.equal(en.studyGroupsPage.noHosted, "You aren't hosting any Study Group yet.");
  assert.equal(zh.studyGroupsPage.noHosted, "你还没有主持任何学习小组。");
  assert.match(app, /\{mineEmpty \? <p className=\{styles\.noMine\}>\{copy\[mineEmpty\]\}<\/p> : null\}/);
});

test("M3: Discover says when nothing matches, and the search waits 300 ms and asks for Discover only", () => {
  assert.equal(discoverEmptyCopy({ listsLoaded: false, count: 0, filtered: true }), null);
  assert.equal(discoverEmptyCopy({ listsLoaded: true, count: 0, filtered: true }), "noDiscoverMatch");
  assert.equal(discoverEmptyCopy({ listsLoaded: true, count: 0, filtered: false }), "noDiscover");
  assert.equal(discoverEmptyCopy({ listsLoaded: true, count: 2, filtered: true }), null);
  assert.equal(en.studyGroupsPage.noDiscoverMatch, "No Study Groups match your search.");
  assert.match(app, /const SEARCH_DEBOUNCE_MS = 300;/);
  assert.match(app, /window\.setTimeout\(\(\) => setQuery\(queryInput\), SEARCH_DEBOUNCE_MS\)/);
  assert.match(app, /<input value=\{queryInput\} onChange=\{\(event\) => setQueryInput\(event\.target\.value\)\}/);
  assert.match(app, /void loadLists\(\{ discoverOnly: true \}\);\s*\}, \[courseFilter, query\]\);/);
  assert.match(app, /const fetchAll = signedIn && !discoverOnly;/);
  // The first load still asks for everything.
  assert.match(app, /useEffect\(\(\) => \{\s*void loadLists\(\);\s*\}, \[signedIn\]\);/);
});

test("M4: without Course access the Create dialog explains it, links to Courses and disables Create", () => {
  assert.match(createForm, /const noCourses = courses !== null && courses\.length === 0;/);
  assert.match(createForm, /copy\.noCourseAccess/);
  assert.match(createForm, /htmlType="submit" loading=\{creating\} disabled=\{creating \|\| noCourses \|\| courses === null\}/);
  assert.equal(en.studyGroupsPage.noCourseAccess, "You need access to a Course before you can create a Study Group for it.");
  assert.equal(zh.studyGroupsPage.viewCourses, "查看课程");
});

test("M5: the join gate shows no Live Sessions count", () => {
  assert.match(app, /\{pane\.kind === "sessions" \? <span className=\{styles\.countBadge\}>\{\(selected\.sessions \|\| \[\]\)\.length\}<\/span> : null\}/);
});

test("M6: every sign-in link comes back to the open group, and a signed-out visitor is asked to sign in to join", () => {
  assert.equal(studyGroupsPageHref("en-GB", null), "/en-GB/portal/study-groups");
  assert.equal(studyGroupsPageHref("zh-CN", "g-1"), "/zh-CN/portal/study-groups?group=g-1");
  assert.equal(studyGroupSignInHref("en-GB", "/en-GB/portal/study-groups?group=g-1"), "/en-GB/portal/sign-in?returnTo=%2Fen-GB%2Fportal%2Fstudy-groups%3Fgroup%3Dg-1");
  assert.match(app, /const signInHref = studyGroupSignInHref\(locale, studyGroupsPageHref\(locale, selectedId\)\);/);
  assert.equal(app.includes("href={`/${locale}/portal/sign-in`}"), false);
  // The open group lives in the address, so the header link (which reads it) returns to it.
  assert.match(app, /setSelectedId\(id\);\s*showGroupInAddress\(id\);/);
  // The site header's Sign In (BUG-0217: the same PortalHeader as every page) returns to the full current URL.
  assert.match(authLink, /authNavigationHref\(locale, mode, window\.location\.href\)/);
  assert.deepEqual(joinGate({ signedIn: false, canJoin: false, courseAvailable: true }), { note: "signInToJoin", action: "sign-in" });
  // Next.js only syncs useSearchParams (the header link) when replaceState gets a state of its own.
  assert.match(app, /window\.history\.replaceState\(null, "", url\.pathname \+ url\.search \+ url\.hash\);/);
  assert.equal(en.studyGroupsPage.signInToJoin, "Sign in to join this Study Group.");
});

test("M8: the English copy reads correctly and counts take their singular", () => {
  const page = en.studyGroupsPage;
  assert.equal(page.noSessions, "There are no Live Sessions yet.");
  assert.equal(page.noMine, "You haven't joined any Study Group yet.");
  assert.equal(page.keyword, "Keyword search...");
  assert.match(page.courseAccessRequired, /^Course access required\. You don't/);
  assert.equal(fillCount("en-GB", page.learners, 1), "1 learner");
  assert.equal(fillCount("en-GB", page.learners, 3), "3 learners");
  assert.equal(fillCount("en-GB", page.attended, 1), "1 member attended");
  assert.equal(fillCount("en-GB", page.attended, 0), "0 members attended");
  assert.equal(fillCount("zh-CN", zh.studyGroupsPage.learners, 1), "1 位学习者");
  assert.equal(fillCount("zh-CN", zh.studyGroupsPage.attended, 1), "1 人参加过");
  assert.equal((app.match(/fillCount\(locale, copy\.learners, group\.memberCount\)/g) || []).length, 2);
  assert.match(app, /fillCount\(locale, copy\.attended, session\.attendees\.length\)/);
});

test("M9: a cancelled group or session, or a session moved later, closes with a notice", () => {
  assert.deepEqual(waitingDialogStep({ ok: false, code: "not_found", data: null }), { kind: "close", errorCode: null, notice: "sessionCancelled" });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { state: "scheduled" } }), { kind: "close", errorCode: null, notice: "sessionRescheduled" });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { seated: false, state: "scheduled" } }), { kind: "close", errorCode: null, notice: "sessionRescheduled" });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { state: "completed" } }), { kind: "close", errorCode: "session_unavailable", notice: null });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { state: "live" } }), { kind: "open-room" });
  assert.deepEqual(waitingDialogStep({ ok: true, code: "ok", data: { state: "starting_soon" } }), { kind: "keep" });
  // The group open on screen was cancelled.
  assert.equal(groupAnswerStep({ ok: false, code: "not_found", shown: true, poll: true }), "cancelled");
  assert.match(app, /if \(step === "cancelled"\) \{\s*\/\/[^\n]*\n\s*forgetOpenGroup\(\);\s*setNotice\("groupCancelled"\);/);
  // The waiting, edit-session and attendees dialogs lose their session.
  assert.equal((app.match(/setNotice\("sessionCancelled"\);/g) || []).length, 3);
  // Closing the waiting dialog releases its seat (the hold effect calls leave).
  assert.match(app, /const held = waitingHoldRef\.current;\s*if \(!held\) return;\s*waitingHoldRef\.current = null;\s*void fetch\(`\/api\/study-groups\/sessions\/\$\{held\}\/leave`/);
  assert.match(app, /\{notice \? <p className=\{styles\.notice\} role="status"><span>\{copy\.notices\[notice\]\}<\/span>/);
  assert.equal(en.studyGroupsPage.notices.groupCancelled, "This Study Group has been cancelled.");
  assert.equal(zh.studyGroupsPage.notices.sessionRescheduled, "这节直播课已改到更晚的时间，你的座位已释放。");
});

test("M23: at phone width the session card is one column and the member column has no fixed height", () => {
  const phone = phoneRules();
  assert.match(phone, /\.session \{ grid-template-columns: minmax\(0, 1fr\);[^}]*\}/);
  assert.match(phone, /\.memberCol \{ min-height: 0; \}/);
  // The phone navigation is the site header's own since BUG-0217.
});

test("M24: the attendees dialog says Nobody yet when empty and its button closes", () => {
  assert.match(app, /attendees\.length \? <ul className=\{styles\.attendeeList\}>[^\n]*: <p className=\{styles\.attendeeEmpty\}>\{copy\.nobodyYet\}<\/p>/);
  assert.match(app, /\{dialog === "attendees" \? copy\.close : copy\.cancel\}/);
  assert.equal(en.studyGroupsPage.nobodyYet, "Nobody yet");
  assert.equal(zh.studyGroupsPage.nobodyYet, "暂时没有人");
});

test("M25: Edit Group uses the create form's fields with a title counter; Session Focus has its own placeholder", () => {
  assert.match(app, /<label className=\{styles\.field\}><span>\{copy\.groupTitle\} <span className=\{styles\.req\}>\*<\/span><\/span><span className=\{styles\.fieldBox\}><input name="title" required maxLength=\{50\} placeholder=\{copy\.enterTitle\} value=\{editTitle\}[^\n]*<span className=\{styles\.counter\}>\{editTitle\.length\}\/50<\/span>/);
  const editAboutField = Array.from(app.matchAll(/<label\b[\s\S]*?<\/label>/g), ([label]) => label)
    .find(label => label.includes('name="about"'));
  assert.ok(editAboutField, "the edit form exposes an About field");
  assert.doesNotMatch(editAboutField, /\srequired\b|aria-required=(?:"true"|\{true\})|styles\.req\b/, "About is optional, including its visible label");
  // Owner request 2026-10-30: Session Focus allows 300 characters (was 50).
  assert.match(app, /<textarea name="focus" disabled=\{timeOnly\} maxLength=\{SESSION_FOCUS_MAX\} placeholder=\{copy\.enterFocus\}[^\n]*\.slice\(0, SESSION_FOCUS_MAX\)[^\n]*\{sessionFocus\.length\}\/\{SESSION_FOCUS_MAX\}/);
  assert.equal(en.studyGroupsPage.enterFocus, "Enter the session focus...");
  assert.equal(zh.studyGroupsPage.enterFocus, "输入本节重点…");
});

test("M26: the created card names the group and Course, and Cancel waits for the create request", () => {
  assert.match(app, /<span className=\{styles\.createdName\}>\{createdGroup\.title\}<\/span><span className=\{styles\.createdBody\}>\{createdGroup\.courseTitle\}<\/span>/);
  assert.match(createForm, /onClick=\{onCancel\} disabled=\{creating\}/);
});

test("M27: the chat box shows focus", () => {
  // The header (language, avatar, navigation labels) is the site PortalHeader since BUG-0217.
  assert.match(css, /\.chatForm:focus-within \{[^}]*border-color: #1d6bff;[^}]*box-shadow:[^}]*\}/);
});


// QA3 review of the groups page (scratchpad qa3/groups.md): findings 1-9 and nits N-a to N-d.

test("QA3 #1: a request that never answers ends as the network failure, and the lists poll runs again", async () => {
  assert.equal(STUDY_GROUP_REQUEST_TIMEOUT_MS, 15_000);
  const originalFetch = globalThis.fetch;
  // AbortSignal.timeout does not keep Node's event loop alive; this does.
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    // A stalled request: no headers ever, until the signal aborts it.
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
    assert.deepEqual(await studyGroupRequest("/api/study-groups?view=mine", undefined, 20), { ok: false, code: "network", message: "", data: null });
    // Headers arrived but the body stalls: the same signal ends the read.
    globalThis.fetch = ((_url: string, init?: RequestInit) => Promise.resolve({
      json: () => new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)); })
    })) as unknown as typeof fetch;
    assert.deepEqual(await studyGroupRequest("/api/study-groups?view=mine", undefined, 20), { ok: false, code: "network", message: "", data: null });
  } finally {
    globalThis.fetch = originalFetch;
    clearTimeout(keepAlive);
  }
  // The settled (timed-out) load frees the poll.
  const lists = latestOnly();
  const stalled = lists.start();
  assert.equal(lists.busy, true, "a poll waits while the load runs");
  lists.settle(stalled);
  assert.equal(lists.busy, false, "after the timeout the next poll runs");
});

test("QA3 #2: a viewer who already holds a seat is never shown Session full", () => {
  assert.equal(sessionFullForViewer({ seatsOpen: 0 }), true);
  assert.equal(sessionFullForViewer({ seatsOpen: 0, viewerSeated: false }), true);
  assert.equal(sessionFullForViewer({ seatsOpen: 0, viewerSeated: true }), false);
  assert.equal(sessionFullForViewer({ seatsOpen: 1, viewerSeated: false }), false);
});

test("QA3 #3: a group whose Course is gone only says so, whatever canJoin says", () => {
  for (const signedIn of [true, false]) {
    for (const canJoin of [true, false]) {
      assert.deepEqual(joinGate({ signedIn, canJoin, courseAvailable: false }), { note: "courseUnavailable", action: null }, `${signedIn}/${canJoin}`);
    }
  }
  assert.deepEqual(joinGate({ signedIn: true, canJoin: true, courseAvailable: true }), { note: "joinAccess", action: "join" });
  assert.deepEqual(joinGate({ signedIn: true, canJoin: false }), { note: "courseAccessRequired", action: "get-course" });
  assert.deepEqual(joinGate({ signedIn: false }), { note: "signInToJoin", action: "sign-in" });
});

test("QA3 #4: a group that loads after a list failure leaves the error pane in place", () => {
  assert.equal(paneStatusAfterGroup("loading"), "ready");
  assert.equal(paneStatusAfterGroup("error"), "error");
  assert.equal(paneStatusAfterGroup("ready"), "ready");
  assert.match(app, /setStatus\(paneStatusAfterGroup\);/);
  assert.equal(app.includes('if (status === "loading") setStatus("ready")'), false);
});

test("QA3 #5 / N-d: only the newest read counts; a late older answer is dropped", () => {
  const reads = latestOnly();
  const refresh = reads.start();
  const afterChange = reads.start();
  assert.equal(reads.isLatest(afterChange), true);
  reads.settle(afterChange);
  assert.equal(reads.isLatest(refresh), false, "the refresh sent before the change lands late and is dropped");
  // An older load settling does not clear busy for the newer one.
  const lists = latestOnly();
  const poll = lists.start();
  const search = lists.start();
  lists.settle(poll);
  assert.equal(lists.busy, true);
  lists.settle(search);
  assert.equal(lists.busy, false);
});

test("QA3 #6: a notice is brought into view on a phone", () => {
  assert.match(app, /useEffect\(\(\) => \{\s*if \(notice\) revealOnPhone\(mainRef\.current, window\.matchMedia\);\s*\}, \[notice\]\);/);
});

test("QA3 #7: only a Study Group id from ?group= is opened, and the path is encoded", () => {
  const id = "0b6f3c1e-2a4d-4e5f-8a9b-1c2d3e4f5a6b";
  assert.equal(studyGroupIdFromQuery(`?group=${id}`), id);
  assert.equal(studyGroupIdFromQuery("?group=..%2F..%2Fapi%2Fstudy-groups%3Fview%3Dmine"), null);
  assert.equal(studyGroupIdFromQuery("?group=.."), null);
  assert.equal(studyGroupIdFromQuery("?other=1"), null);
  assert.equal(studyGroupPath("a/b?c"), "/api/study-groups/a%2Fb%3Fc");
  assert.equal(app.includes("`/api/study-groups/${id}`"), false);
});

test("QA3 #8: every Related Course line names an unavailable Course instead of going blank", () => {
  assert.equal(groupCourseLabel({ courseTitle: "", courseAvailable: false }, en.studyGroupsPage.courseUnavailable), "This Course is no longer available.");
  assert.equal(groupCourseLabel({ courseTitle: "German History", courseAvailable: true }, "x"), "German History");
  assert.equal(groupCourseLabel({ courseTitle: "German History" }, "x"), "German History");
  // The sheet and edit dialog show Related Course, and both cards show the unavailable label.
  assert.equal((app.match(/groupCourseLabel\(selected,/g) || []).length, 2);
  assert.equal((app.match(/className=\{styles\.courseUnavailable\}>\{groupCourseLabel\(group,/g) || []).length, 2);
  assert.equal((app.match(/className=\{styles\.cardAbout\}>\{group\.about\}/g) || []).length, 2);
  assert.equal(app.includes("{selected?.courseTitle}"), false);
});

test("QA3 #9: a group never shown that is not found keeps its error panel; one on screen that vanishes was cancelled", () => {
  assert.equal(groupAnswerStep({ ok: false, code: "not_found", shown: false, poll: true }), "error");
  assert.equal(groupAnswerStep({ ok: false, code: "not_found", shown: false, poll: false }), "error");
  assert.equal(groupAnswerStep({ ok: false, code: "not_found", shown: true, poll: false }), "cancelled");
  assert.equal(groupAnswerStep({ ok: false, code: "network", shown: true, poll: true }), "ignore");
  assert.equal(groupAnswerStep({ ok: false, code: "network", shown: true, poll: false }), "error");
});

test("QA3 N-a / N-b: Discover's outcome is announced, and a failed search shows under the search box", () => {
  assert.match(app, /<div role="status">\{discoverEmpty && !discoverError \? <p className=\{styles\.noMine\}>/);
  assert.equal(studyGroupListFailurePlace({ poll: false, loadedOnce: true, discoverOnly: true, code: "error" }), "discover");
  assert.equal(studyGroupListFailurePlace({ poll: false, loadedOnce: true, discoverOnly: true, code: "unauthenticated" }), "pane");
  assert.equal(studyGroupListFailurePlace({ poll: false, loadedOnce: false, discoverOnly: true, code: "error" }), "pane");
  assert.equal(studyGroupListFailurePlace({ poll: true, loadedOnce: true, discoverOnly: false, code: "error" }), "none");
  assert.match(css, /\.discoverError \{[^}]*\}/);
});

test("QA3 N-c: the zh-CN sidebar lines end alike, and Dismiss is not Close", () => {
  for (const key of ["noMine", "noHosted", "noDiscover", "noDiscoverMatch"] as const) assert.ok(zh.studyGroupsPage[key].endsWith("。"), key);
  assert.notEqual(zh.studyGroupsPage.dismiss, zh.studyGroupsPage.close);
});

test("a gateway response cannot confirm departure or hide the retry prompt", async () => {
  const originalFetch = globalThis.fetch;
  const leave = (status: number, body: unknown) => {
    globalThis.fetch = async () => Response.json(body, { status });
    return studyGroupRequest("/api/study-groups/sessions/example/leave", { method: "POST" });
  };
  try {
    const network = { ok: false, code: "network", message: "", data: null };
    assert.deepEqual(await leave(503, { ok: false, error: "unavailable" }), network);
    assert.deepEqual(await leave(502, { ok: true, code: "ok", message: "", data: {} }), network);
    assert.deepEqual(await leave(200, null), network);
    assert.deepEqual(await leave(200, { ok: "true" }), network);
    assert.deepEqual(await leave(503, { ok: false, code: "  " }), network);
    const ended = { ok: false, code: "session_unavailable", message: "Ended", data: null };
    assert.deepEqual(await leave(409, ended), ended);
    assert.deepEqual(await leave(200, { ok: true, code: "ok", message: "" }), network);
    assert.deepEqual(await leave(200, { ok: true, code: "error", message: "", data: {} }), network);
    const success = { ok: true, code: "ok", message: "", data: { left: true } };
    assert.deepEqual(await leave(200, success), success);
  } finally { globalThis.fetch = originalFetch; }
});
