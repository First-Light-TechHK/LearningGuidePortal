import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { isModelingLifeDemoHost, modelingLifeDemo } from "../../services/modelingLifeDemo";
import { previewLessonOutline } from "../../lib/previewLessonPresentation";
import { buildTextLessonPreview } from "../../services/textLessonPreview";

test("the demo accepts both test site hostnames and excludes unrelated hosts", () => {
  for (const host of ["www.ilovelearningguide.com", "WWW.ILOVELEARNINGGUIDE.COM:443", "ilovelearningguide.com", "ilovelearningguide.com:443"]) {
    assert.equal(isModelingLifeDemoHost(host), true, host);
  }
  for (const host of ["", "www.ilovelearningguide.com:8080", "preview.ilovelearningguide.com", "ilovelearningguide.com.example.org"]) {
    assert.equal(isModelingLifeDemoHost(host), false, host);
  }
});

test("demo reader opens the two authored images from the text and the video timeline", async () => {
  const course = modelingLifeDemo();
  const lessons = course.sections.flatMap(section => section.lessons);
  assert.equal(lessons.length, 1);
  const { contents } = buildTextLessonPreview(lessons[0], "modeling-life", false);
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { DemoLesson } from './components/portal/modeling-life-demo/DemoLesson';
      const root = createRoot(document.getElementById('root'));
      window.mount = props => root.render(<DemoLesson {...props}/>);` },
    platform: "browser", jsx: "automatic", bundle: true, write: false, outfile: "demo.js",
    loader: { ".css": "css", ".module.css": "local-css", ".woff2": "dataurl" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "demo-fixture", setup(builder) {
      builder.onResolve({ filter: /^next\/(dynamic|image|navigation|link)$/ }, args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ loader: "tsx", resolveDir: process.cwd(),
        contents: args.path === "next/dynamic" ? "export default () => () => null" :
          args.path === "next/navigation" ? "export const useRouter = () => ({ push() {}, refresh() {} })" :
          args.path === "next/link" ? "import React from 'react';export default p => <a {...p}/>" :
          "import React from 'react';export default p => <img {...p}/>" }));
      builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, external: true }));
    }}],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/courses/") || path.startsWith("/portal/")) {
        return route.fulfill({ body: await readFile("public" + path), contentType: path.endsWith(".svg") ? "image/svg+xml" : "image/png" });
      }
      return route.fulfill({ body: '<div id="root"></div>', contentType: "text/html" });
    });
    await page.goto("http://demo.test");
    await page.addStyleTag({content: bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text});
    await page.addScriptTag({content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text});
    async function mount(mode: string) {
      await page.evaluate(props => (window as unknown as { mount: (p: unknown) => void }).mount(props), { preferredMode: mode, locale: "en-GB", courseTitle: course.title, courseId: "modeling-life",
        lesson: { ...lessons[0], contents }, outline: previewLessonOutline(course, "en-GB", true),
        entitled: true, initialCompleted: false, nextHref: null, tutorOnline: false, poster: course.cover });
    }
    async function checkImage(number: number) {
      const image = page.getByRole("dialog").locator(`img[src$="lesson1-exhibit-${number}.png"]`);
      await image.waitFor();
      await image.evaluate(async img => (img as HTMLImageElement).decode());
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({state: "hidden"});
    }
    await mount("text");
    await page.getByRole("heading", { name: "Deep Learning" }).waitFor();
    assert.equal(await page.locator("[data-reading-outline]").count(), 1);
    await page.getByRole("button", { name: "Explore more" }).click();
    await checkImage(1);
    await page.getByRole("button", { name: /^展品 1\.4/ }).click();
    await checkImage(2);
    await mount("video");
    for (const [number, seconds] of [[1, 37], [2, 164]]) {
      await page.locator("video").evaluate((video, time) => {
        Object.defineProperty(video, "duration", { configurable: true, value: 1800 });
        Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: time });
        video.dispatchEvent(new Event(time === 37 ? "timeupdate" : "seeked"));
      }, seconds);
      const prompt = page.getByRole("button", {name: "Click to explore more", exact: true});
      await prompt.nth(1).waitFor();
      const surface = page.locator(".la-video-surface");
      await surface.hover({position: {x: 20, y: 20}});
      assert.equal(await surface.evaluate(button => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");
      await prompt.nth(number === 1 ? 1 : 0).click();
      await checkImage(number);
      await prompt.nth(1).click();
      await checkImage(number);
      await page.locator("video").evaluate((video, time) => {
        (video as HTMLVideoElement).currentTime = time;
        video.dispatchEvent(new Event("timeupdate"));
      }, seconds + 15);
      await prompt.first().waitFor({state: "hidden"});
    }
  } finally { await browser.close(); }
});
