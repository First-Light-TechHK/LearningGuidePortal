import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const contents = [
  { id: "a", title: "Segment A", type: "video", mode: "lecture", url: "/a.webm", videoSegment: { id: "segment-a", index: 0, offsetSeconds: 0, durationSeconds: 10 }, nodes: [] },
  { id: "b", title: "Segment B", type: "video", mode: "lecture", url: "/b.webm", videoSegment: { id: "segment-b", index: 1, offsetSeconds: 10, durationSeconds: 10 }, nodes: [] },
];
const snapshot = (bookmark?: Record<string, unknown>, lessonId = "lesson") => ({
  versions: { [lessonId]: { video: "version-1" } },
  bookmarks: bookmark ? { [lessonId]: { video: bookmark } } : {},
});

const bookmarkTimeout = 5000;
let bundle: string;
let browser: Awaited<ReturnType<typeof chromium.launch>>;

before(async () => {
  const result = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, { useEffect, useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { useLessonBookmarks } from "./components/portal/useLessonBookmarks";
      function Harness(p) {
        const root = useRef(null);
        const [selected, setSelected] = useState(p.initialContentId || p.contents[0]?.id || "");
        const resume = useLessonBookmarks({ root, courseId: p.courseId, lessonId: p.lessonId, mode: "video", enabled: true,
          ownerId: "owner", initial: p.snapshot, contents: p.contents, language: "en-GB", restorePolicy: p.restorePolicy,
          initialContentId: p.initialContentId, selectedContentId: selected, onRestoreContent: setSelected });
        useEffect(() => { window.__flushBookmark = resume.flush; window.__hookMounted = true; }, [resume.flush]);
        useEffect(() => { window.__bookmarkError = resume.error; window.__savedVideo = resume.bookmarks[p.lessonId]?.video; });
        useEffect(() => {
          if (!p.readyIds.includes(selected)) return;
          const video = root.current?.querySelector("video");
          if (video) window.__markReady(selected);
        }, [selected, p.readyIds.join(",")]);
        return <><div ref={root}>
          <button onClick={() => {
            resume.cancelRestore();
            Object.defineProperty(root.current.querySelector("video"), "currentTime", { configurable: true, writable: true, value: 4 });
          }}>Jump to point</button>
          <video key={p.reuseVideo ? "video" : selected} className="la-lesson-video la-controlled-video" data-bookmark-content-id={selected} /></div>{resume.error && <span role="alert">save failed</span>}</>;
      }
      const root = createRoot(document.getElementById("root"));
      function TextReader({owner, lesson}) {
        const root = useRef(null);
        const sync = useLessonBookmarks({ root, courseId: "course", lessonId: lesson, mode: "text", enabled: true,
          ownerId: owner, language: "en-GB", contents: [], onRestoreContent: () => {},
          initial: { versions: { [lesson]: { text: "edition" } }, bookmarks: {} } });
        return <div ref={root}>
          <div data-text-reader data-bookmark-ready="true">
            {["first", "second", "third", "fourth"].map(id => <section key={id} data-text-point-id={id}>
              <div className="la-prose">{Array.from({length:10}, (_, i) =>
                <p key={i} style={{height:42,lineHeight:"32px",margin:0}}>{id} paragraph {i}</p>)}</div>
            </section>)}
          </div>
          <output data-rev={sync.bookmarks[lesson]?.text?.revision || 0} data-reload={sync.reloadRequired} data-switched={String(!!sync.accountChanged)}/>
        </div>;
      }
      window.readText = (owner, lesson) => flushSync(() =>
        root.render(<TextReader key={owner + "/" + lesson} owner={owner} lesson={lesson}/>));

      window.mount = props => flushSync(() => root.render(<Harness key={props.key} {...props} />));
      window.markReady = window.__markReady = id => {
        const video = [...document.querySelectorAll("video")].find(item => item.dataset.bookmarkContentId === id);
        if (!video) return;
        for (const [key, value] of Object.entries({ duration: 10, readyState: 4, currentTime: video.currentTime || 0, paused: true, seeking: false }))
          Object.defineProperty(video, key, { configurable: true, writable: true, value });
        video.dispatchEvent(new Event("loadedmetadata"));
      };
      window.setVideoTime = (id, seconds, event) => {
        const video = [...document.querySelectorAll("video")].find(item => item.dataset.bookmarkContentId === id);
        if (!video) throw new Error("video target missing");
        Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: seconds });
        video.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        video.dispatchEvent(new Event(event));
      };
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ args: ["--mute-audio", "--disable-audio-output"] });
});

after(async () => { await browser.close(); });

async function openCase() {
  const page = await browser.newPage();
  const requests: Record<string, unknown>[] = [];
  const requestWaiters = new Set<{ count: number; resolve: () => void }>();
  const responses: Array<number | { status: number; error: string }> = [];
  let releaseBlocked: (() => void) | undefined;
  let blockNextPost = false;
  await page.route("http://bookmark-recovery.test/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/study/bookmarks" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, any>;
      requests.push(body);
      for (const waiter of [...requestWaiters]) if (requests.length >= waiter.count) { requestWaiters.delete(waiter); waiter.resolve(); }
      if (blockNextPost) {
        blockNextPost = false;
        await new Promise<void>(resolve => { releaseBlocked = resolve; });
      }
      const reply = responses.shift() ?? 200;
      if (typeof reply !== "number") return route.fulfill({ status: reply.status, json: { ok: false, error: reply.error } });
      const status = reply;
      if (status !== 200) return route.fulfill({ status, json: { ok: false, error: "temporary_failure" } });
      const data: Record<string, any> = { ...body, revision: body.expectedRevision + 1, lpNumber: "01.1", updatedAt: new Date().toISOString() };
      delete data.expectedRevision;
      delete data.expectedLessonRevision;
      return route.fulfill({ json: { ok: true, data } });
    }
    if (url.pathname === "/api/study/bookmarks" && route.request().method() === "GET") {
      return route.fulfill({ json: { ok: true, data: snapshot() } });
    }
    return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
  });
  await page.goto("http://bookmark-recovery.test");
  await page.addScriptTag({ content: bundle });
  const mount = (props: Record<string, unknown>) => page.evaluate(props => (window as any).mount(props), props);
  const setPending = (lessonId: string, request: Record<string, unknown>, latest?: Record<string, unknown>) => page.evaluate(({ lessonId, request, latest }) => {
    const key = `learning-guide:bookmark:owner:course:${lessonId}:video:en-GB`;
    sessionStorage.setItem(key, JSON.stringify({ request, latest }));
  }, { lessonId, request, latest });
  const waitForRequests = (count: number) => {
    if (requests.length >= count) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = { count, resolve: () => { clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        requestWaiters.delete(waiter);
        reject(new Error(`Expected ${count} bookmark POST(s), observed ${requests.length}`));
      }, bookmarkTimeout);
      requestWaiters.add(waiter);
    });
  };
  const expectReplay = async (revision: number) => {
    await Promise.all([
      waitForRequests(1),
      page.waitForFunction(({ key, next }) => {
        const saved = (window as any).__savedVideo;
        return saved?.clientEventId === "pending-local" && saved.revision === next && sessionStorage.getItem(key) === null;
      }, { key: queueKey, next: revision + 1 }, { timeout: bookmarkTimeout }),
    ]);
    assert.equal(requests.length, 1);
    const expected = { courseId: "course", lessonId: "lesson", mode: "video", language: "en-GB", contentVersion: "version-1",
      clientEventId: "pending-local", contentId: "b", positionMs: 3400, expectedRevision: revision, expectedLessonRevision: revision };
    for (const [key, value] of Object.entries(expected)) assert.equal(requests[0][key], value, key);
  };
  return { page, requests, responses, mount, setPending, waitForRequests, expectReplay, releasePost: () => releaseBlocked?.(), blockPost: () => { blockNextPost = true; } };
}

function pending(contentId: string, positionMs: number, expectedRevision: number, expectedLessonRevision: number, clientEventId = "pending-local") {
  return { courseId: "course", lessonId: "lesson", mode: "video", language: "en-GB", contentVersion: "version-1", contentId,
    positionMs, expectedRevision, expectedLessonRevision, clientEventId };
}

test("a newer pending segment beats the server checkpoint and waits for its own media", async () => {
  const { page, mount, setPending, expectReplay } = await openCase();
  try {
    await setPending("lesson", pending("b", 3400, 1, 1), { contentId: "b", positionMs: 3400 });
    await mount({ key: "lesson", courseId: "course", lessonId: "lesson", initialContentId: "a", restorePolicy: "position", contents,
      snapshot: snapshot({ mode: "video", contentId: "a", positionMs: 2200, contentVersion: "version-1", revision: 1, clientEventId: "server" }), readyIds: ["a", "b"] });
    await page.waitForFunction(() => (window as any).__hookMounted);
    await page.waitForFunction(() => document.querySelector("video")?.dataset.bookmarkContentId === "b");
    await page.waitForFunction(() => Math.abs((document.querySelector("video") as HTMLVideoElement).currentTime - 3.4) < 0.001);
    assert.equal(await page.locator("video").getAttribute("data-bookmark-content-id"), "b");
    await expectReplay(1);
  } finally { await page.close(); }
});

test("an empty server checkpoint with start policy preserves a recoverable local position", async () => {
  const { page, mount, setPending, expectReplay } = await openCase();
  try {
    await setPending("lesson", pending("b", 3400, 0, 0));
    await mount({ key: "lesson", courseId: "course", lessonId: "lesson", initialContentId: null, restorePolicy: "start", contents,
      snapshot: snapshot(), readyIds: ["a", "b"] });
    await page.waitForFunction(() => document.querySelector("video")?.dataset.bookmarkContentId === "b");
    await page.waitForFunction(() => Math.abs((document.querySelector("video") as HTMLVideoElement).currentTime - 3.4) < 0.001);
    await expectReplay(0);
  } finally { await page.close(); }
});

test("a ready event from the old lesson cannot restore a pending target after a lesson switch", async () => {
  const { page, requests, mount, setPending } = await openCase();
  try {
    await setPending("lesson", pending("b", 3400, 1, 1));
    await mount({ key: "first", courseId: "course", lessonId: "lesson", initialContentId: "a", restorePolicy: "position", contents,
      snapshot: snapshot({ mode: "video", contentId: "a", positionMs: 2200, contentVersion: "version-1", revision: 1, clientEventId: "server" }), readyIds: ["a"] });
    await page.waitForFunction(() => document.querySelector("video")?.dataset.bookmarkContentId === "b");
    assert.equal(await page.locator("video").evaluate(video => (video as HTMLVideoElement).currentTime), 0, "the unloaded B target must not consume A's metadata event");

    const nextContents = [{ ...contents[0], id: "c", title: "Lesson Two", videoSegment: { ...contents[0].videoSegment, id: "segment-c" } }];
    await mount({ key: "second", courseId: "course", lessonId: "lesson-2", initialContentId: "c", restorePolicy: "position", contents: nextContents,
      snapshot: snapshot({ mode: "video", contentId: "c", positionMs: 800, contentVersion: "version-1", revision: 1, clientEventId: "server-two" }, "lesson-2"), readyIds: ["c"] });
    await page.waitForFunction(() => Math.abs((document.querySelector("video") as HTMLVideoElement).currentTime - 0.8) < 0.001);
    assert.equal(await page.locator("video").getAttribute("data-bookmark-content-id"), "c");
    assert.equal(requests.some(request => request.lessonId === "lesson-2" && request.contentId === "b"), false);
  } finally { await page.close(); }
});

test("the first failed save retries idempotently, then flushes the newest position", async () => {
  const { page, requests, responses, mount, blockPost, releasePost, waitForRequests } = await openCase();
  try {
    responses.push(503);
    blockPost();
    await mount({ key: "lesson", courseId: "course", lessonId: "lesson", initialContentId: null, restorePolicy: "start", contents, snapshot: snapshot(), readyIds: ["a"] });
    await page.waitForFunction(() => (window as any).__hookMounted);
    const firstPost = page.waitForRequest(request => request.url().endsWith("/api/study/bookmarks") && request.method() === "POST");
    await page.evaluate(() => (window as any).setVideoTime("a", 2.1, "playing"));
    await page.evaluate(() => (window as any).setVideoTime("a", 2.1, "pause"));
    await firstPost;
    await waitForRequests(1);
    assert.equal(requests.length, 1);
    await page.evaluate(() => (window as any).setVideoTime("a", 3.2, "timeupdate"));
    releasePost();
    await page.waitForFunction(() => (window as any).__bookmarkError === true);
    await page.evaluate(() => (window as any).__flushBookmark());
    await waitForRequests(3);
    assert.equal(requests[1].clientEventId, requests[0].clientEventId, "the retry must reuse its original idempotency key");
    assert.deepEqual(requests.slice(0, 3).map(request => [request.contentId, request.positionMs]), [["a", 2100], ["a", 2100], ["a", 3200]]);
    assert.notEqual(requests[2].clientEventId, requests[1].clientEventId, "the newer position is a new checkpoint after the retry is acknowledged");
  } finally { await page.close(); }
});

test("an explicit point jump before metadata wins over both initial start and stored position", async () => {
  const { page, mount } = await openCase();
  try {
    for (const policy of ["start", "position"]) {
      const saved = { mode: "video", contentId: "a", positionMs: 2200, contentVersion: "version-1", revision: 1, clientEventId: "server" };
      await mount({ key: policy, courseId: "course", lessonId: "lesson", initialContentId: null, restorePolicy: policy,
        contents, snapshot: snapshot(policy === "position" ? saved : undefined), readyIds: [] });
      await page.getByRole("button", { name: "Jump to point" }).click();
      await page.evaluate(() => (window as any).markReady("a"));
      assert.equal(await page.locator("video").evaluate(node => (node as HTMLVideoElement).currentTime), 4, policy);
    }
  } finally { await page.close(); }
});

test("a captured video position is cached before a network flush", async () => {
  const { page, requests, mount } = await openCase();
  try {
    await mount({ key: "lesson", courseId: "course", lessonId: "lesson", initialContentId: null, restorePolicy: "start", contents, snapshot: snapshot(), readyIds: ["a"] });
    await page.waitForFunction(() => (window as any).__hookMounted);
    await page.evaluate(() => (window as any).setVideoTime("a", 1.75, "timeupdate"));
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("learning-guide:bookmark:owner:course:lesson:video:en-GB") || "null")?.latest?.positionMs === 1750);
    const cached = await page.evaluate(() => JSON.parse(sessionStorage.getItem("learning-guide:bookmark:owner:course:lesson:video:en-GB") || "null"));
    assert.deepEqual(cached.latest, { contentId: "a", positionMs: 1750 });
    assert.equal(cached.request, undefined, "capture should persist before a request is created");
    assert.equal(requests.length, 0);
  } finally { await page.close(); }
});

const queueKey = "learning-guide:bookmark:owner:course:lesson:video:en-GB";
const freshLesson = () => ({ courseId: "course", lessonId: "lesson", initialContentId: "a", restorePolicy: "position",
  contents, snapshot: snapshot(), readyIds: ["a"] });

test("a flush before video metadata does not save an initial zero", async () => {
  const { page, requests, mount } = await openCase();
  try {
    for (const policy of ["position", "start"]) {
      await mount({ ...freshLesson(), key: "unloaded-" + policy, restorePolicy: policy, initialContentId: null, readyIds: [],
        snapshot: snapshot({ mode: "video", contentId: "a", positionMs: 45555, contentVersion: "version-1", revision: 1, clientEventId: "server" }) });
      await page.waitForFunction(() => (window as any).__hookMounted);
      await page.evaluate(async () => { await (window as any).__flushBookmark(); });
      assert.equal(requests.length, 0, policy);
    }
  } finally { await page.close(); }
});

test("a timed-out save releases navigation and retries the same event on reconnect", async () => {
  const { page, requests, mount, blockPost, releasePost, waitForRequests } = await openCase();
  try {
    await mount({ ...freshLesson(), key: "timeout" });
    await page.waitForFunction(() => (window as any).__hookMounted);
    blockPost();
    await page.evaluate(() => {
      (window as any).setVideoTime("a", 2, "pause");
    });
    await waitForRequests(1);
    await page.evaluate(async () => { await (window as any).__flushBookmark(); });
    releasePost();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await waitForRequests(2);
    assert.equal(requests[1].clientEventId, requests[0].clientEventId);
    assert.equal(requests[1].positionMs, 2000);
  } finally { releasePost(); await page.close(); }
});

test("content_changed keeps a versioned event without applying it to another release", async () => {
  const { page, requests, responses, mount, setPending } = await openCase();
  try {
    responses.push({ status: 409, error: "content_changed" });
    const event = pending("a", 2300, 0, 0);
    await setPending("lesson", event);
    await mount({ ...freshLesson(), key: "published" });
    await page.getByRole("alert").waitFor();
    const stored = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "null"), queueKey);
    assert.deepEqual((await stored())?.request, event);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    assert.equal(requests.length, 1, "a changed edition cannot acknowledge an incompatible write");
    await mount({ ...freshLesson(), key: "replacement", snapshot: { versions: { lesson: { video: "version-2" } }, bookmarks: {} } });
    await page.evaluate(async () => { await (window as any).__flushBookmark(); });
    assert.equal(await page.locator("video").evaluate(v => (v as HTMLVideoElement).currentTime), 0);
    assert.equal(requests.length, 1);
    await mount({ ...freshLesson(), key: "compatible-again" });
    await page.waitForFunction(key => sessionStorage.getItem(key) === null, queueKey, { timeout: bookmarkTimeout });
    assert.deepEqual(requests, [event, event]);
  } finally { await page.close(); }
});

test("a pending compatible checkpoint survives a catalogue interruption and a renamed publication", async () => {
  const { page, requests, responses, mount, setPending } = await openCase();
  try {
    responses.push({ status: 503, error: "bookmark_unavailable" });
    const event = pending("a", 3100, 0, 0);
    await setPending("lesson", event);
    await mount({ ...freshLesson(), key: "old-title" });
    await page.getByRole("alert").waitFor();
    await mount({ ...freshLesson(), key: "new-title" });
    await page.waitForFunction(key => sessionStorage.getItem(key) === null, queueKey, { timeout: bookmarkTimeout });
    assert.deepEqual(requests,[event,event]);
    assert.equal(await page.locator("video").evaluate(v => (v as HTMLVideoElement).currentTime), 3.1);
  } finally { await page.close(); }
});

test("a stale checkpoint waits for a real interaction after refreshing", async () => {
  const { page, requests, responses, mount, waitForRequests } = await openCase();
  try {
    responses.push({ status: 409, error: "stale_bookmark" });
    await mount({ ...freshLesson(), key: "conflict" });
    await page.waitForFunction(() => (window as any).__hookMounted);
    await page.evaluate(() => (window as any).setVideoTime("a", 2, "pause"));
    await waitForRequests(1);
    await page.waitForTimeout(300);
    await page.evaluate(async () => {
      (window as any).setVideoTime("a", 2.5, "timeupdate");
      await (window as any).__flushBookmark();
      window.dispatchEvent(new Event("pagehide"));
    });
    assert.equal(requests.length, 1);
    await page.locator("video").click();
    await page.evaluate(() => (window as any).setVideoTime("a", 3, "pause"));
    await waitForRequests(2);
    assert.equal(requests[1].positionMs, 3000);
  } finally { await page.close(); }
});

test("a 403 origin mismatch keeps the event through remount and sends the latest sample only after acknowledgement", async () => {
  const { page, requests, responses, setPending, mount } = await openCase();
  try {
    const first = pending("a", 2300, 0, 0);
    responses.push({ status: 403, error: "forbidden_origin" });
    await setPending("lesson", first, { contentId: "a", positionMs: 4100 });
    await mount({ ...freshLesson(), key: "proxy" });
    await page.getByRole("alert").waitFor();
    const stored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "null"), queueKey);
    assert.deepEqual(stored?.request, first);
    assert.equal(stored.latest.positionMs, 4100);
    assert.equal(requests.length, 1);
    await mount({ ...freshLesson(), key: "corrected" });
    await page.waitForFunction(key => sessionStorage.getItem(key) === null, queueKey, { timeout: bookmarkTimeout });
    assert.deepEqual(requests.map(r => r.positionMs), [2300, 2300, 4100]);
    assert.equal(requests[0].clientEventId, requests[1].clientEventId);
    assert.notEqual(requests[1].clientEventId, requests[2].clientEventId);
    assert.equal(requests[2].expectedRevision, 1);
  } finally { await page.close(); }
});

for (const error of ["forbidden", "unclassified"]) {
  test("a 403 " + error + " discards the rejected queue, even with a newer sample in flight", async () => {
    const { page, requests, responses, setPending, mount } = await openCase();
    try {
      responses.push({ status: 403, error });
      await setPending("lesson", pending("a", 2300, 0, 0), { contentId: "a", positionMs: 4100 });
      await mount({ ...freshLesson(), key: "denied" });
      await page.getByRole("alert").waitFor();
      assert.equal(await page.evaluate(key => sessionStorage.getItem(key), queueKey), null);
      await page.evaluate(() => (window as any).__flushBookmark());
      assert.equal(requests.length, 1);
    } finally { await page.close(); }
  });
}


test("forbidden_origin cannot acknowledge a pause or keep retrying on every page event", async () => {
  const { page, requests, responses, mount } = await openCase();
  try {
    responses.push({ status: 403, error: "forbidden_origin" });
    await mount({ ...freshLesson(), key: "behind-proxy" });
    await page.waitForFunction(() => (window as any).__hookMounted);
    await page.evaluate(() => (window as any).setVideoTime("a", 2.1, "playing"));
    await page.evaluate(() => (window as any).setVideoTime("a", 2.1, "pause"));
    await page.getByRole("alert").waitFor();
    const read = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "null"), queueKey);
    assert.equal((await read())?.request.clientEventId, requests[0].clientEventId);
    await page.evaluate(() => (window as any).setVideoTime("a", 4.2, "timeupdate"));
    await page.evaluate(() => (window as any).__flushBookmark());
    assert.equal((await read()).latest.positionMs, 4200);
    assert.equal(requests.length, 1);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(key => sessionStorage.getItem(key) === null, queueKey, { timeout: bookmarkTimeout });
    assert.deepEqual(requests.map(r => r.positionMs), [2100, 2100, 4200]);
    assert.equal(requests[0].clientEventId, requests[1].clientEventId);
    assert.equal(requests[2].expectedRevision, 1);
  } finally { await page.close(); }
});

test("a late entitlement refusal cannot erase a replacement event", async () => {
  const { page, requests, responses, mount, blockPost, releasePost, setPending, waitForRequests } = await openCase();
  try {
    blockPost();
    responses.push({ status: 403, error: "forbidden" });
    await setPending("lesson", pending("a", 2100, 0, 0));
    await mount({ ...freshLesson(), key: "old" });
    await waitForRequests(1);
    const other = pending("a", 5100, 0, 0, "other-event");
    await setPending("lesson", other);
    releasePost();
    await page.getByRole("alert").waitFor();
    const queue = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "null"), queueKey);
    assert.deepEqual(queue.request, other);
    assert.equal(requests.length, 1);
  } finally { await page.close(); }
});

for (const action of ["read", "leave", "layout", "republish", "switch-lesson", "switch-account", "transient", "wrong-session"]) {
  test("text conflict while revalidating: " + action, async () => {
    const page = await browser.newPage({ viewport: { width: 850, height: 360 } });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const posts: { contentId: string; expectedRevision: number; expectedLessonRevision: number; clientEventId: string }[] = [];
    const endpoint = "/api/study/bookmarks";
    let reads = 0;
    const expectedOwners: (string | undefined)[] = [];
    const enter = (user = "owner", lesson = "lesson") => page.evaluate(([u, l]) => {
      (window as unknown as { readText(user: string, lesson: string): void }).readText(u, l);
    }, [user, lesson]);
    const frames = () => page.evaluate(async () => {
      for (let n = 0; n < 6; n++) await new Promise<void>(done => requestAnimationFrame(() => done()));
    });
    const leave = () => page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    try {
      await page.route("http://bookmarks.test/**", async route => {
        const request = route.request();
        if (request.isNavigationRequest()) {
          return route.fulfill({ contentType: "text/html", body: '<!doctype html><body style="margin:0"><div id="root"></div>' });
        }
        if (new URL(request.url()).pathname !== endpoint) return route.abort();
        expectedOwners.push(request.headers()["x-lg-expected-user"]);
        if (request.method() === "POST") {
          const input = request.postDataJSON();
          posts.push(input);
          if (posts.length === 1) return route.fulfill({ status: 409, json: { ok: false, error: "stale_bookmark" } });
          return route.fulfill({ json: { ok: true, data: { ...input, revision: 2, lpNumber: "1.3" } } });
        }
        reads++;
        if (action === "transient" && reads <= 2) return route.fulfill({ status: 503, json: { ok: false, error: "bookmark_unavailable" } });
        if (action === "wrong-session") return route.fulfill({ status: 403, json: { ok: false, error: "account_changed" } });
        await hold;
        const text = action === "republish" ? "new-edition" : "edition";
        return route.fulfill({ json: { ok: true, data: {
          versions: { lesson: { text } }, bookmarks: { lesson: { text: {
            mode: "text", contentId: "first", paragraphId: "first:paragraph:0", contentVersion: text,
            revision: 1, lpNumber: "1.1", clientEventId: "another-device",
          } } },
        } } });
      });
      await page.goto("http://bookmarks.test/lesson");
      await page.addScriptTag({ content: bundle });
      const owner = action === "transient" ? "reader/甲" : "owner";
      await enter(owner);
      await frames();
      await page.mouse.move(100, 80);
      await page.mouse.wheel(0, 424);
      await page.waitForFunction(() => scrollY >= 420);
      await frames();
      const refreshing = page.waitForRequest(r => r.method() === "GET" && r.url().includes(endpoint));
      await leave();
      await refreshing;
      if (action === "transient" || action === "wrong-session") {
        await page.waitForSelector('output[data-reload="true"]', { state: "attached", timeout: 3000 });
        if (action === "wrong-session") {
          await page.mouse.wheel(0, 420);
          await frames();
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          await leave();
          await frames();
          assert.equal(await page.locator("output").getAttribute("data-switched"), "true");
          assert.deepEqual([posts.length, reads], [1, 1]);
          return;
        }
        const failed = page.waitForResponse(r => r.status() === 503 && r.url().includes(endpoint), { timeout: 3000 });
        await page.mouse.wheel(0, 420);
        await (await failed).finished();
        await page.waitForFunction(() => scrollY >= 840);
        await frames();
        assert.equal(posts.length, 1);
        release();
        await page.mouse.wheel(0, 420);
        await page.waitForFunction(() => scrollY >= 1260);
        await frames();
        await leave();
        await page.waitForSelector('output[data-rev="2"]', { state: "attached", timeout: 3000 });
        assert.deepEqual(posts.map(p => p.contentId), ["second", "fourth"]);
        assert.equal(posts[1].expectedLessonRevision, 1);
        assert.equal(await page.locator("output").getAttribute("data-reload"), "false");
        assert.equal(expectedOwners.length, 5);
        assert.ok(expectedOwners.every(value => value === encodeURIComponent(owner)));
        return;
      }
      if (action === "layout") await page.evaluate(() => scrollBy(0, 420));
      else await page.mouse.wheel(0, 420);
      await page.waitForFunction(() => scrollY >= 840);
      await frames();
      assert.equal(await page.evaluate(() => document.elementFromPoint(14, 10)?.closest("section")?.dataset.textPointId), "third");
      if (action === "leave") await leave();
      if (action === "switch-account") await enter("other");
      if (action === "switch-lesson") await enter("owner", "next");
      const refreshed = page.waitForResponse(r => r.request().method() === "GET" && r.url().includes(endpoint));
      release();
      await (await refreshed).finished();
      await frames();
      if (action === "read" || action === "layout" || action === "republish") await leave();
      const save = action === "read" || action === "leave";
      if (save) await page.waitForSelector('output[data-rev="2"]', { state: "attached", timeout: 3000 });
      await frames();
      assert.deepEqual(posts.map(p => p.contentId), save ? ["second", "third"] : ["second"]);
      if (save) {
        assert.deepEqual([posts[1].expectedRevision, posts[1].expectedLessonRevision], [1, 1]);
        assert.notEqual(posts[0].clientEventId, posts[1].clientEventId);
      }
      if (action.startsWith("switch")) assert.equal(await page.locator("output").getAttribute("data-rev"), "0");
    } finally { release(); await page.close(); }
  });
}

test("a rejected event cannot replay samples taken before the conflict", async () => {
  const { page, requests, responses, setPending, mount } = await openCase();
  try {
    const event = pending("a", 2300, 0, 0);
    responses.push({ status: 409, error: "stale_bookmark" });
    await setPending("lesson", event, { contentId: "a", positionMs: 4100 });
    const refreshed = page.waitForResponse(r => r.request().method() === "GET" && r.url().includes("/api/study/bookmarks"));
    await mount({ ...freshLesson(), key: "conflict" });
    await (await refreshed).finished();
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), queueKey), null);
    assert.deepEqual(requests.map(r => r.clientEventId), [event.clientEventId]);
  } finally { await page.close(); }
});
