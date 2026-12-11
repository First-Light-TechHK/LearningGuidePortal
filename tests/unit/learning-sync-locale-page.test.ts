import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import type { Route } from "playwright";

async function buildSync() {
  return build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {CourseDetailSync} from './components/portal/CourseDetailSync';import {OverviewModeSync} from './components/portal/OverviewModeSync';const root=createRoot(document.getElementById('root'));window.refreshCount=0;window.mount=p=>flushSync(()=>root.render(p?(p.kind==='course'?<CourseDetailSync {...p}/>:<OverviewModeSync {...p}/>):null));` },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    plugins: [{ name: "router", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "router", namespace: "router" }));
      builder.onLoad({ filter: /.*/, namespace: "router" }, () => ({ contents: "const router={refresh(){window.refreshCount++}};export const useRouter=()=>router" }));
    } }],
  });
}

test("learning sync requests the current locale without false refresh and detects restored changes", async () => {
  const bundle = await buildSync();
  const browser = await chromium.launch();
  try {
    for (const kind of ["course", "overview"] as const) {
      for (const locale of ["zh-CN", "en-GB"] as const) {
        const page = await browser.newPage();
        const apiPath = kind === "course" ? "/api/portal/courses/modeling-life" : "/api/my-learning/overview";
        const requests: string[] = [];
        let restored = false;
        await page.route("http://learning-sync.test/**", async (route: Route) => {
          const url = new URL(route.request().url());
          if (url.pathname === apiPath) {
            requests.push(url.pathname + url.search);
            const requestedLocale = url.searchParams.get("locale");
            // Without the page locale, the route's default language deliberately
            // disagrees with this cached page snapshot.
            const defaultLanguage = requestedLocale === locale;
            if (kind === "course") {
              const pageState = {
                pageState: "available", cta: "continue_learning",
                actionLessonId: defaultLanguage && !restored ? "lesson-1" : "lesson-2",
                progress: defaultLanguage && !restored ? 10 : 25,
                openedLearningPointCount: 1, bookmarkRevision: 0,
                preferredMode: null, syllabus: [],
              };
              return route.fulfill({ json: { ok: true, page: pageState } });
            }
            const course = {
              courseId: "modeling-life", mode: "text",
              currentLessonId: defaultLanguage && !restored ? "lesson-1" : "lesson-2",
              courseStatus: "published",
            };
            return route.fulfill({ json: { ok: true, user: { id: "owner" }, overview: { courses: [course] } } });
          }
          return route.fulfill({ contentType: "text/html", body: "<!doctype html><div id='root'></div>" });
        });

        await page.goto(`http://learning-sync.test/${locale}/page`);
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const initialResponse = page.waitForResponse(response => response.url().includes(apiPath));
        const props = kind === "course"
          ? { kind, locale, slug: "modeling-life", snapshot: { pageState: "available", cta: "continue_learning", actionLessonId: "lesson-1", progress: 10, openedLearningPointCount: 1, bookmarkRevision: 0, preferredMode: null } }
          : { kind, locale, userId: "owner", courses: [{ courseId: "modeling-life", mode: "text", currentLessonId: "lesson-1" }] };
        await page.evaluate(value => (window as any).mount(value), props);
        await initialResponse;
        await page.waitForLoadState("networkidle");
        assert.deepEqual(requests, [`${apiPath}?locale=${locale}`], `${kind} initial read uses ${locale}`);
        assert.equal(await page.evaluate(() => (window as any).refreshCount), 0, `${kind} does not refresh from another language's default data`);

        restored = true;
        const restoredResponse = page.waitForResponse(response => response.url().includes(apiPath));
        await page.evaluate(() => dispatchEvent(new Event("focus")));
        await restoredResponse;
        await page.waitForFunction(() => (window as any).refreshCount === 1, null, { timeout: 5_000 });
        assert.deepEqual(requests, [`${apiPath}?locale=${locale}`, `${apiPath}?locale=${locale}`], `${kind} restoration read keeps ${locale}`);
        assert.equal(await page.evaluate(() => (window as any).refreshCount), 1, `${kind} detects a real locale-specific change exactly once`);
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
