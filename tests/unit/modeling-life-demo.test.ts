import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, expect, type Page } from "playwright/test";
import { assertFlowerPicture } from "./helpers/video-picture";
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

async function withDemoReader(check: (page: Page, mount: (mode: string) => Promise<void>) => Promise<void>) {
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
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/courses/") || path.startsWith("/portal/")) {
        return route.fulfill({ body: await readFile("public" + path), contentType: path.endsWith(".svg") ? "image/svg+xml" : "image/png" });
      }
      return route.fulfill({ body: '<!doctype html><div id="root"></div>', contentType: "text/html" });
    });
    await page.goto("http://demo.test");
    await page.addStyleTag({content: bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text});
    await page.addScriptTag({content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text});
    async function mount(mode: string) {
      await page.evaluate(props => (window as unknown as { mount: (p: unknown) => void }).mount(props), { preferredMode: mode, locale: "en-GB", courseTitle: course.title, courseId: "modeling-life",
        lesson: { ...lessons[0], contents }, outline: previewLessonOutline(course, "en-GB", true),
        entitled: true, initialCompleted: false, nextHref: null, tutorOnline: false, poster: course.cover });
    }
    await check(page, mount);
  } finally { await browser.close(); }
}

test("demo reader opens the two authored images from the text and the video timeline", async () => {
  await withDemoReader(async (page, mount) => {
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
    const coffee = page.locator('img[src$="/lesson-1-image2.png"]');
    await coffee.hover();
    assert.equal(await coffee.evaluate(image => getComputedStyle(image).cursor), "pointer");
    await coffee.click({position: {x: 10, y: 10}});
    await checkImage(1);
    await page.getByText("Explore more", {exact: true}).click();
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
      const surface = page.locator(".la-video-surface");
      const prompt = page.locator(".la-video-explore-hint");
      await expect(prompt).toHaveText("Click to explore more");
      await expect(surface).toHaveAccessibleName("Click to explore more");
      await surface.hover({position: {x: 20, y: 20}});
      assert.equal(await surface.evaluate(button => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");
      await surface.click({position: {x: 120, y: 80}});
      await checkImage(number);
      await surface.click({position: {x: 120, y: 80}});
      await checkImage(number);
      await page.locator("video").evaluate((video, time) => {
        (video as HTMLVideoElement).currentTime = time;
        video.dispatchEvent(new Event("timeupdate"));
      }, seconds + 15);
      await prompt.waitFor({state: "hidden"});
    }
  });
});

test("demo lesson keeps the playing picture visible when the pointer reveals the controls", async () => {
  await withDemoReader(async (page, mount) => {
    const clip = await readFile("tests/fixtures/media/flower.webm");
    await page.route("**/*", route => route.request().resourceType() === "media"
      ? route.fulfill({ contentType: "video/webm", body: clip })
      : route.fallback());
    await mount("video");
    const video = page.locator(".la-video-stage video");
    const toolbar = page.locator(".la-video-controls");
    const position = () => video.evaluate(el => (el as HTMLVideoElement).currentTime);
    await video.evaluate(el => {
      const media = el as HTMLVideoElement;
      media.muted = true;
      media.loop = true; // Keep this five-second fixture playing on slower CI workers.
    });
    await toolbar.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(position).toBeGreaterThan(0);

    await page.mouse.move(1, 1);
    await expect(toolbar).toHaveCSS("opacity", "0");
    await assertFlowerPicture(video, "in the Demo before hover", false);
    await page.locator(".la-video-surface").hover();
    await expect(toolbar).toHaveCSS("opacity", "1");
    const frames = () => video.evaluate(el => (el as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);
    const entered = await frames();
    await expect.poll(frames).toBeGreaterThan(entered);
    await assertFlowerPicture(video, "in the Demo while hovering", true);
    await page.mouse.move(1, 1);
    await expect(toolbar).toHaveCSS("opacity", "0");
    await assertFlowerPicture(video, "in the Demo after leaving", false);
  });
});
