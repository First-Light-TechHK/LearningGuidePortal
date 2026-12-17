import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const english = { play: "Play", seek: "Seek", pip: "Enter picture-in-picture" };
const players = [
  {
    name: "VideoPlayer",
    component: `import {VideoPlayer} from "./components/video-player/VideoPlayer";
      const player = <VideoPlayer src="/clip.webm" preload="auto" muted/>;`,
    labels: english,
  },
  ...(["en-GB", "zh-CN"] as const).map(locale => ({
    name: `Lesson VideoPlayer (${locale})`,
    component: `import {VideoPlayer} from "./components/video-player/VideoPlayer";
      import {videoPlayerLabels} from "./components/portal/videoPlayerLabels";
      const player = <VideoPlayer labels={videoPlayerLabels("${locale}")} src="/clip.webm" preload="auto" muted/>;`,
    labels: locale === "en-GB" ? english : { play: "播放", seek: "播放进度", pip: "进入画中画" },
  })),
];

for (const player of players) {
  test(`${player.name}: hydration adopts already-loaded video metadata and enables the first play click`,
    { timeout: 20000 }, () => checkHydration(player));
}

async function checkHydration({ component, labels }: (typeof players)[number]) {
  const pageComponent = `import React from "react";\n${component}`;
  const [serverBundle, browserBundle, clip] = await Promise.all([
    build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: pageComponent + `
        import {renderToString} from "react-dom/server";
        export const html = renderToString(player);
      ` },
      bundle: true, write: false, platform: "node", packages: "external",
      jsx: "automatic", outfile: "player.cjs", loader: { ".css": "empty" },
    }),
    build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: pageComponent + `
        import {hydrateRoot} from "react-dom/client";
        hydrateRoot(document.querySelector("main"), player);
      ` },
      bundle: true, write: false, platform: "browser", jsx: "automatic", outfile: "player.js",
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    readFile("tests/fixtures/media/flower.webm"),
  ]);
  const compiled = { exports: {} as { html: string } };
  new Function("require", "module", "exports", serverBundle.outputFiles[0].text)(
    createRequire(import.meta.url), compiled, compiled.exports,
  );

  const script = browserBundle.outputFiles.find(file => file.path.endsWith(".js"))!;
  const style = browserBundle.outputFiles.find(file => file.path.endsWith(".css"))!;
  const server = createServer((request, response) => {
    if (request.url === "/hydrate.js") {
      return response.writeHead(200, { "Content-Type": "text/javascript" }).end(script.text);
    }
    if (request.url === "/clip.webm") {
      return response.writeHead(200, { "Content-Type": "video/webm", "Content-Length": clip.length }).end(clip);
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      `<!doctype html><style>${style.text}</style><main>${compiled.exports.html}</main><script async src="/hydrate.js"></script>`,
    );
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  let releaseScript!: () => void;
  const holdScript = new Promise<void>(resolve => { releaseScript = resolve; });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.route("**/hydrate.js", async route => {
      await holdScript;
      await route.continue();
    });
    await page.addInitScript(() => {
      document.addEventListener("canplaythrough", () => {
        (window as Window & { preHydrationVideoReady?: boolean }).preHydrationVideoReady = true;
      }, { capture: true });
    });
    const browserErrors: string[] = [];
    page.on("pageerror", error => browserErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "domcontentloaded" });
    const play = page.getByRole("button", { name: labels.play, exact: true });
    const surface = page.locator(".la-video-surface");
    assert.equal(await play.isDisabled(), true, "the visible server-rendered Play is disabled");
    assert.equal(await surface.isDisabled(), true, "the server-rendered video surface is disabled");
    const box = await surface.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.equal(await page.locator("video").evaluate(video => video instanceof HTMLVideoElement && video.paused), true);

    const metadata = await page.waitForFunction(() => {
      const video = document.querySelector("video")!;
      return (window as Window & { preHydrationVideoReady?: boolean }).preHydrationVideoReady && Number.isFinite(video.duration) && {
        duration: video.duration,
        pipSupported: document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function",
      };
    }).then(handle => handle.jsonValue());
    assert.ok(metadata && metadata.duration > 0);
    const serverVideo = await page.locator("video").elementHandle();

    releaseScript();
    await play.and(page.locator("button:enabled")).waitFor();
    assert.equal(await surface.isEnabled(), true, "the video surface is active after hydration");
    assert.equal(await serverVideo?.evaluate(node => node === document.querySelector("video")), true, browserErrors.join("\n"));
    const seek = page.getByRole("slider", { name: labels.seek, exact: true });
    assert.equal(Number(await seek.getAttribute("max")), metadata.duration);
    assert.equal(await seek.isEnabled(), true);
    const pip = page.getByRole("button", { name: labels.pip, exact: true });
    assert.equal(await pip.isEnabled(), metadata.pipSupported);
    await play.click();
    await page.waitForFunction(() => {
      const media = document.querySelector("video")!;
      return !media.paused && media.currentTime > 0.3 && media.getVideoPlaybackQuality().totalVideoFrames > 0;
    });
    assert.deepEqual(browserErrors, []);
  } finally {
    releaseScript();
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
